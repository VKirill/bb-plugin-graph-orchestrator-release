import { expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import { DEFAULT_GIT_DELIVERY_SETTINGS, parseResilientOrchestratorSettings } from "@/src/modules/pm-room/server";
import { createGitDeliveryService, v2RunCopies } from "@/src/modules/execution-pool/server";
import { runWorkspaceSchema } from "@/src/contracts/run-workspace-schemas";
import { driverWithAgents, RECEIPT, RUN_ID } from "./fixtures/driver";

const pass = { status: "pass", summary: "Done" };
const plan = {
  ...pass, slices: [{ id: "core", title: "Core", task: "Code core", ownsPaths: ["src/core.ts"], dependsOn: [], doneWhen: ["ok"] }],
};
const fail = { status: "fail", summary: "Wrong total", blockers: [{ sliceId: "core", problem: "Sum counts tax twice" }] };
const actual = { providerId: "codex", model: "gpt-6.3-astra" };
const planned = { providerId: "google", model: "gemini-4-hydrogen" };

async function toReview(env: ReturnType<typeof driverWithAgents>) {
  await env.start();
  await env.handIn("plan:", plan);
  await env.handIn("code:", pass);
}

it.each(["ui_owner_click", "agent"] as const)("[af76c968ad0b] waits for explicit delivery consent via %s after a v1 upgrade", async (source) => {
  const settings = parseResilientOrchestratorSettings({
    allowGreenAutoAdvance: false,
    gitDelivery: { deliveryTarget: "merge-to-main-and-push" },
    roleModels: {
      "code-worker": { ...planned, reasoningLevel: "medium" },
      "code-critic": { ...actual, reasoningLevel: "medium" },
    },
  });
  const deliverAndCleanup = vi.fn(async () => RECEIPT);
  let reply = "";
  const env = driverWithAgents({
    settings: { getSettings: async () => settings },
    delivery: { deliverAndCleanup },
    bridge: { readOwnerWords: async () => reply ? [{ text: reply, at: env.now() }] : [] },
  });
  try {
    await toReview(env);
    await env.handIn("review:", pass);
    await env.driver.reconcileRunningRuns();
    await env.driver.settled();
    expect(deliverAndCleanup).not.toHaveBeenCalled();
    expect(env.run()).toMatchObject({ status: "awaiting_human", stopReason: "delivery_approval", delivery: null });
    expect(env.stages().at(-1)).toMatchObject({ stage: "review", verdict: "pass" });
    const resume = { runId: RUN_ID, action: "continue", answer: "Доставить " + RUN_ID };
    for (reply of ["", "Не доставлять", "Доставить другой-запуск"]) {
      env.pass(10);
      expect(await env.driver.controlRun(resume, "agent")).toMatchObject({ ok: false });
    }
    expect(deliverAndCleanup).not.toHaveBeenCalled();
    reply = source === "agent" ? resume.answer : "";
    env.pass(10);
    expect(await env.driver.controlRun(resume, source)).toMatchObject({ ok: true });
    await env.driver.settled();
    expect(deliverAndCleanup).toHaveBeenCalledTimes(1);
    expect(env.run().status).toBe("completed");
  } finally { env.close(); }
});

it("[af76c968ad0b] checks the section veto before resuming an old, unconfirmed delivery", async () => {
  const deliverAndCleanup = vi.fn(async () => RECEIPT);
  const env = driverWithAgents({
    delivery: { deliverAndCleanup },
    settings: { getSettings: async () => parseResilientOrchestratorSettings({
      allowGreenAutoAdvance: false,
      roleModels: { coder: { ...planned, reasoningLevel: "medium" }, critic: { ...actual, reasoningLevel: "medium" } },
    }) },
  });
  try {
    await toReview(env);
    await env.handIn("review:", pass);
    const { allowGreenAutoAdvance: _old, ...data } = env.run().data;
    env.runs.updateRun(RUN_ID, { data, status: "running", stoppedAt: null, stopReason: null });
    env.runs.journalStage({ runId: RUN_ID, stageKey: "delivery:d-1", stage: "delivery", role: "program", status: "running" });
    await env.driver.reconcileRunningRuns();
    await env.driver.settled();
    expect(deliverAndCleanup).not.toHaveBeenCalled();
    expect(env.run()).toMatchObject({ status: "awaiting_human", stopReason: "delivery_approval" });
    await env.driver.controlRun({ runId: RUN_ID, action: "continue" }, "ui_owner_click");
    await env.driver.settled();
    expect(deliverAndCleanup).toHaveBeenCalledTimes(1);
    expect(env.run().status).toBe("completed");
  } finally { env.close(); }
});

it.each(["build_fix", "review_fix"])("[3ec95defdca9][3c9b1264f660] attributes a refused %s turn to the original author", async (kind) => {
  let author = "";
  let refused = false;
  let checks = 0;
  let reviewer = "";
  const env = driverWithAgents({
    checks: { execute: async () => ({ ok: ++checks > 1 || kind !== "build_fix", summary: "Check total" }) },
    bridge: {
      continueThread: async () => { refused = true; return false; },
      inspectThreadCompletion: async ({ threadId }) => ({
        threadId, state: "idle", error: null, output: "Done.", lastActivityAt: null,
        ...(threadId === author ? refused ? actual : planned : threadId === reviewer ? actual : {}),
      }),
    },
  });
  try {
    await env.start();
    await env.handIn("plan:", plan);
    author = env.chat("code:");
    await env.handIn("code:", pass);
    if (kind === "review_fix") await env.handIn("review:", fail);
    expect(refused).toBe(true);
    expect(env.stages().find(s => s.stage === "code")).toMatchObject(actual);
    if (kind === "build_fix") {
      expect(env.chat("build_fix:")).not.toBe(author);
      await env.handIn("build_fix:", pass);
      reviewer = env.chat("review:");
      await env.handIn("review:", pass);
    } else {
      expect(env.spawned.filter(s => s.role === "code-worker")).toHaveLength(1);
      expect(env.run()).toMatchObject({ reviewRound: 0, reviewFixCount: 0 });
    }
    expect(env.run()).toMatchObject({ status: "awaiting_human", stopReason: "review_unavailable", delivery: null });
  } finally { env.close(); }
});

it("[3ec95defdca9] retains the only model snapshot while a refused send is still uncertain", async () => {
  let refused = false;
  let unknown = true;
  const env = driverWithAgents({
    bridge: {
      continueThread: async () => { refused = true; return false; },
      inspectThreadCompletion: async ({ threadId }) => refused && unknown
        ? { threadId, state: "unknown", error: null, output: null, ...actual }
        : { threadId, state: "idle", error: null, output: "Done." },
    },
  });
  try {
    await toReview(env);
    await env.handIn("review:", fail);
    expect(env.stages().at(-1)?.status).toBe("pending_spawn");
    unknown = false;
    await env.driver.reconcileRunningRuns();
    expect(env.stages().find(s => s.stage === "code")).toMatchObject(actual);
    expect(env.run()).toMatchObject({ status: "awaiting_human", stopReason: "review_unavailable", reviewRound: 0 });
    expect(env.spawned.filter(s => s.role === "code-worker")).toHaveLength(1);
  } finally { env.close(); }
});

it.each(["verdict", "recovery"])("[06cb56258c7a] rechecks the other author before the first repair at %s", async (when) => {
  let second = "";
  let corrected = false;
  let uncertain = false;
  const send = vi.fn(async () => {
    uncertain = when === "recovery" && !corrected;
    return !uncertain;
  });
  const env = driverWithAgents({
    bridge: {
      continueThread: send,
      inspectThreadCompletion: async ({ threadId }) => ({
        threadId, state: uncertain ? "unknown" : "idle", error: null, output: "Done.",
        ...(threadId === second ? corrected ? actual : planned : {}),
      }),
    },
  });
  try {
    await env.start();
    await env.handIn("plan:", { ...pass, slices: [
      ...plan.slices, { ...plan.slices[0], id: "tax", ownsPaths: ["src/tax.ts"], dependsOn: ["core"] },
    ] });
    await env.handIn("code:s-core", pass);
    second = env.chat("code:s-tax");
    await env.handIn("code:s-tax", pass);
    expect(env.stages().find(s => s.threadId === second)).toMatchObject({ ...planned, data: { modelObserved: true } });
    corrected = when === "verdict";
    await env.handIn("review:", fail);
    if (when === "recovery") {
      expect(env.stages().at(-1)).toMatchObject({ stage: "review_fix", status: "pending_spawn" });
      uncertain = false;
      corrected = true;
      send.mockClear();
      await env.driver.reconcileRunningRuns();
      await env.driver.settled();
    }
    expect(send).not.toHaveBeenCalled();
    expect(env.stages().some(s => (s.stage === "review_fix" || s.stage === "strong_fix") && s.status !== "cancelled")).toBe(false);
    expect(env.stages().find(s => s.threadId === second)).toMatchObject(actual);
    expect(env.stages().find(s => s.stage === "review")?.verdict).toBe("unavailable");
    expect(env.run()).toMatchObject({ status: "awaiting_human", stopReason: "review_unavailable", reviewRound: 0, reviewFixCount: 0 });
  } finally { env.close(); }
});

it.each([1, 2])("[c6088d469e20][ab547e70e453] checks the original verdict again on slice two, poll %i", async (at) => {
  let second = "";
  let checking = false;
  let polls = 0;
  const env = driverWithAgents({
    bridge: {
      inspectThreadCompletion: async ({ threadId }) => ({
        threadId, state: "idle", error: null, output: "Done.",
        ...(threadId === second ? checking && ++polls >= at ? actual : planned : {}),
      }),
    },
  });
  try {
    await env.start();
    await env.handIn("plan:", { ...pass, slices: [
      ...plan.slices, { ...plan.slices[0], id: "tax", ownsPaths: ["src/tax.ts"], dependsOn: ["core"] },
    ] });
    await env.handIn("code:s-core", pass);
    second = env.chat("code:s-tax");
    await env.handIn("code:s-tax", pass);
    await env.handIn("review:", { ...fail, blockers: [...fail.blockers, { sliceId: "tax", problem: "Wrong rate" }] });
    checking = true;
    await env.handIn("review_fix:", pass);
    expect(env.run()).toMatchObject({ status: "awaiting_human", stopReason: "review_unavailable", delivery: null });
    expect(env.stages().find(s => s.stage === "review")?.verdict).toBe("unavailable");
    expect(env.stages().filter(s => s.stage === "review_fix")).toHaveLength(1);
    expect(env.continued).toHaveLength(1);
    await env.driver.controlRun({ runId: RUN_ID, action: "continue" }, "ui_owner_click");
    await env.driver.settled();
    expect(env.stages().at(-1)).toMatchObject({ stage: "review", status: "running" });
    expect(env.continued).toHaveLength(1);
  } finally { env.close(); }
});

it.each(["push", "merge", "update-ref", "join"])("[7ffdaddb1c12][6a13b4a3dbb5] closes at the last Git check before %s", async (when) => {
  const commands: string[] = [];
  const commit = "b".repeat(40);
  const delivery = createGitDeliveryService({
    coreBridgeService: {},
    getGitDeliverySettings: () => ({
      ...DEFAULT_GIT_DELIVERY_SETTINGS, baseBranch: "main",
      deliveryTarget: when === "push" ? "push-branch" : "merge-to-main-and-push",
    }),
    hostCaller: {
      inspectRunSource: async () => ({
        kind: "repository", repoRoot: "/project", branch: "main", headCommit: "a".repeat(40),
        changedFiles: [], changedFileCount: 0, unfinishedOperation: null, defaultBranch: "main",
        isDefaultBranchCertain: true, existingBranches: ["main"], goesLiveFrom: [],
      }),
      scanAddedSecrets: async () => {
        if (when === "push") await env.driver.handleThreadDeleted("thr-owner");
        return {
          findings: [], findingCount: 0, findingsTruncated: false, scanErrors: [], scanErrorCount: 0,
          scanErrorsTruncated: false, scannedUntrackedFiles: 0, durationMs: 1,
        };
      },
      runZeroLeakWorker: async ({ argv, workspaceRoot }) => {
        const cmd = argv[1]!;
        commands.push(cmd);
        if (cmd === "worktree" || (when === "join" && cmd === "symbolic-ref" && workspaceRoot === "/work/project")) {
          await env.driver.handleThreadDeleted("thr-owner");
        }
        const stdoutSnippet = cmd === "rev-parse" && argv[2] === "--is-inside-work-tree" ? "true"
          : cmd === "symbolic-ref" ? "refs/heads/feat/x"
          : cmd === "remote" ? "origin"
          : cmd === "worktree" && when === "merge" ? "worktree /project\nbranch refs/heads/main"
          : argv.at(-1) === "refs/heads/main^{commit}" ? "a".repeat(40)
          : ["rev-parse", "merge-tree", "commit-tree"].includes(cmd) ? commit : "";
        return {
          launched: true, exitCode: cmd === "merge-base" ? 1 : 0, timedOut: false, durationMs: 1,
          exposedEnvKeys: [], stdoutSnippet, stderrSnippet: "",
        };
      },
    },
  });
  const env = driverWithAgents({ delivery });
  try {
    await toReview(env);
    if (when === "join") {
      env.runs.updateRun(RUN_ID, { runWorkspace: { ...env.run().runWorkspace!, startBranch: "feature" } });
    }
    await env.handIn("review:", pass);
    expect(env.run().status).toBe("closed");
    expect(commands.filter(cmd => ["push", "merge", "update-ref", "fetch"].includes(cmd))).toEqual([]);
    expect(env.stages().at(-1)).toMatchObject({ stage: "delivery", status: "cancelled", verdict: null });
    expect(env.run().delivery).toBeNull();
  } finally { env.close(); }
});

it("[cc881b3087ff] releases the copy if the parent disappeared during preparation", async () => {
  const release = vi.fn(async () => ({ released: true, reason: null }));
  const env = driverWithAgents({
    workspace: {
      prepare: async () => {
        await env.driver.handleThreadDeleted("thr-owner");
        return {
          kind: "ready", own: { environmentId: "copy", workspacePath: "/work/copy", hostId: "host" },
          runWorkspace: runWorkspaceSchema.parse({
            mode: "own", sourcePath: "/work/project", repoRoot: "/work/project", worktreePath: "/work/copy",
            branchName: "feat/x", baseCommit: "a".repeat(40), startBranch: "main",
          }),
        };
      },
      restoreReviewedFiles: async () => ({ files: [], savedAs: null }),
      release, releaseFinished: async () => ({}),
    },
  });
  try {
    const started = await env.start();
    expect(started).toMatchObject({ ok: false, reasonCode: "parent_deleted" });
    expect(env.spawned).toHaveLength(0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ environmentId: "copy", workspaceRoot: "/work/copy" }));
  } finally { env.close(); }
});

it("[cc881b3087ff] closes active work beyond 200 newer runs only in the deleted chat", async () => {
  const env = driverWithAgents();
  try {
    await toReview(env);
    const original = env.run();
    env.runs.createRun({ ...original, runId: "paused", status: "paused" });
    env.runs.createRun({ ...original, runId: "waiting", status: "awaiting_human" });
    for (let i = 0; i < 200; i++) {
      env.runs.createRun({ ...original, runId: "ended-" + i, status: "completed" });
    }
    env.runs.createRun({ ...original, runId: "other", parentThreadId: "another" });
    await env.driver.handleThreadDeleted("thr-owner");
    expect(env.run().status).toBe("closed");
    expect(env.run("paused").status).toBe("closed");
    expect(env.run("waiting").status).toBe("closed");
    expect(env.run("ended-0").status).toBe("completed");
    expect(env.run("other").status).toBe("running");
  } finally { env.close(); }
});

it.each(["first send", "retry"])("[7ffdaddb1c12] parent deletion prevents the %s and frees the copy", async (when) => {
  const release = vi.fn(async () => ({ released: true, reason: null }));
  const deliverAndCleanup = vi.fn(async () => RECEIPT);
  const env = driverWithAgents({
    delivery: { deliverAndCleanup },
    workspace: {
      prepare: async () => ({
        kind: "ready", own: { environmentId: "env-copy", workspacePath: "/work/copy", hostId: "host" },
        runWorkspace: runWorkspaceSchema.parse({
          mode: "own", sourcePath: "/work/project", repoRoot: "/work/project", worktreePath: "/work/copy",
          branchName: "feat/x", baseCommit: "a".repeat(40), startBranch: "main",
        }),
      }),
      restoreReviewedFiles: async () => {
        if (when === "first send" && env.stages().at(-1)?.stage === "delivery") {
          await env.driver.handleThreadDeleted("thr-owner");
        }
        return { files: [], savedAs: null };
      },
      release,
      releaseFinished: async () => ({}),
    },
    checks: { execute: async ({ stageKey }) => ({
      ok: true, reviewChange: {
        patchPath: "change.diff", baseCommit: "a".repeat(40), tree: "b".repeat(40), round: stageKey.split(":")[1]!,
        fileCount: 1, added: 1, deleted: 0, files: [],
      },
    }) },
  });
  try {
    if (when === "retry") deliverAndCleanup.mockImplementationOnce(async () => {
      await env.driver.handleThreadDeleted("thr-owner");
      const error = "ETIMEDOUT while pushing";
      return { ...RECEIPT, ok: false, commitSha: null, pushed: false, worktreeCleaned: false, summary: error, error };
    });
    await toReview(env);
    await env.handIn("review:", pass);
    expect(env.run().status).toBe("closed");
    expect(deliverAndCleanup).toHaveBeenCalledTimes(when === "retry" ? 1 : 0);
    expect(env.run().delivery).toBeNull();
    expect(env.stages().at(-1)).toMatchObject({ stage: "delivery", status: "cancelled", verdict: null });
    expect(release).toHaveBeenCalledTimes(1);
    expect(env.notices).toHaveLength(0);
  } finally { env.close(); }
});

it.each(["owner", "automatic", "recovery", "reviewer"])("[824847b92dda] rechecks approval before %s delivery retry", async (retry) => {
  let author = "";
  let reviewer = "";
  let late = false;
  const deliverAndCleanup = vi.fn(async () => {
    if (late) return RECEIPT;
    const error = retry === "automatic" ? "ETIMEDOUT while pushing" : "Permission denied";
    late = retry === "automatic";
    return { ...RECEIPT, ok: false, commitSha: null, pushed: false, worktreeCleaned: false, summary: error, error };
  });
  const env = driverWithAgents({
    delivery: { deliverAndCleanup },
    bridge: {
      inspectThreadCompletion: async ({ threadId }) => ({
        threadId, state: "idle", error: null, output: "Done.",
        ...(retry === "reviewer" && threadId === reviewer ? late ? planned : actual : {}),
        ...(retry !== "reviewer" && late && threadId === author ? actual : {}),
      }),
    },
  });
  try {
    await toReview(env);
    author = env.chat("code:");
    reviewer = env.chat("review:");
    await env.handIn("review:", pass);
    if (retry !== "automatic") {
      expect(env.run().stopReason).toBe("delivery_failed");
      late = true;
      if (retry === "owner" || retry === "reviewer") {
        await env.driver.controlRun({ runId: RUN_ID, action: "continue" }, "ui_owner_click");
      } else {
        env.runs.updateRun(RUN_ID, { status: "running", stopReason: null, stoppedAt: null });
        env.runs.journalStage({ runId: RUN_ID, stageKey: "delivery:d-2", stage: "delivery", role: "program", status: "running" });
        await env.driver.reconcileRunningRuns();
      }
      await env.driver.settled();
    }
    expect(deliverAndCleanup).toHaveBeenCalledTimes(1);
    expect(env.run()).toMatchObject({ status: "awaiting_human", stopReason: "review_unavailable" });
    expect(env.stages().find(s => s.stage === "review")?.verdict).toBe("unavailable");
    await env.driver.controlRun({ runId: RUN_ID, action: "continue" }, "ui_owner_click");
    await env.driver.settled();
    expect(env.stages().at(-1)).toMatchObject({
      stage: "review", status: "running", providerId: retry === "reviewer" ? "codex" : "claude-code",
    });
    await env.handIn("review:", pass);
    expect(env.run().status).toBe("completed");
    expect(deliverAndCleanup).toHaveBeenCalledTimes(2);
  } finally { env.close(); }
});

it.each(["repair", "checks", "review", "silent", "second checks"])("[96a48757a278][3c5333dc8b62] replaces a full verdict invalidated during %s", async (when) => {
  let second = "";
  let late = false;
  const bases: Array<string | null> = [];
  const env = driverWithAgents({
    bridge: {
      inspectThreadCompletion: async ({ threadId }) => ({
        threadId, state: "idle", error: null, output: "Done.", ...(late && threadId === second ? actual : {}),
      }),
    },
    checks: { execute: async ({ run }) => {
      // As on the project machine, only a supplied previous tree narrows the patch.
      const base = run.fixRound > 0 ? run.reviewChange?.tree : undefined;
      if (run.fixRound > 0) {
        bases.push(base ?? null);
        if (when === "checks" || (when === "second checks" && run.fixRound === 2)) late = true;
      }
      return { ok: true, reviewChange: {
        patchPath: base ? "repair.diff" : "all.diff", baseCommit: "a".repeat(40),
        tree: (run.fixRound ? "c" : "b").repeat(40), round: "r" + run.fixRound,
        fileCount: 2, added: 2, deleted: 0, files: [], ...(base ? { incrementalFromTree: base } : {}),
      } };
    } },
  });
  try {
    await env.start();
    await env.handIn("plan:", { ...pass, slices: [
      ...plan.slices, { ...plan.slices[0], id: "tax", ownsPaths: ["src/tax.ts"], dependsOn: ["core"] },
    ] });
    await env.handIn("code:s-core", pass);
    second = env.chat("code:s-tax");
    await env.handIn("code:s-tax", pass);
    await env.handIn("review:", fail);
    late = when === "repair";
    await env.handIn("review_fix:", pass);
    if (when === "review" || when === "silent") {
      expect(env.prompt("review:r1")).toContain("repair.diff");
      late = true;
      if (when === "silent") {
        await env.driver.handleThreadIdle(env.chat("review:r1"), "No verdict yet.");
        await env.driver.settled();
      } else {
        await env.handIn("review:r1", pass);
      }
    }
    if (when === "second checks") {
      await env.handIn("review:r1", fail);
      await env.handIn("strong_fix:", pass);
    }
    expect(env.run()).toMatchObject({ status: "awaiting_human", stopReason: "review_unavailable", delivery: null });
    await env.driver.controlRun({ runId: RUN_ID, action: "continue" }, "ui_owner_click");
    await env.driver.settled();
    expect(bases.at(-1)).toBeNull();
    if (when === "second checks") {
      // The three configured companies all wrote code. There is no independent full reviewer.
      expect(env.run()).toMatchObject({ status: "awaiting_human", stopReason: "review_unavailable", delivery: null });
      expect(env.stages().filter(s => s.stage === "review").map(s => s.verdict)).toEqual(["unavailable", "unavailable", "unavailable"]);
      return;
    }
    expect(env.prompt("review:r1")).toContain("all.diff");
    expect(env.prompt("review:r1")).not.toContain("only what changed");
    expect(env.stages().at(-1)).toMatchObject({ stage: "review", providerId: "claude-code" });
    await env.handIn("review:r1", pass);
    expect(env.run()).toMatchObject({ status: "completed", reviewFixCount: 1 });
  } finally { env.close(); }
});

it.each([false, true])("[e73bdef56f98] only a corrected form can replace a refusal (corrected: %s)", async (corrected) => {
  const env = driverWithAgents();
  try {
    await toReview(env);
    const thread = env.chat("review:");
    expect((await env.driver.submitStageResult(thread, pass)).ok).toBe(true);
    expect((await env.driver.submitStageResult(thread, { ...fail, blockers: [] })).ok).toBe(false);
    expect(env.stages().at(-1)).toMatchObject({ result: null, formRefusals: 1 });
    if (corrected) expect((await env.driver.submitStageResult(thread, fail)).ok).toBe(true);
    await env.driver.handleThreadIdle(thread, "V2_STATUS: pass");
    await env.driver.settled();
    expect(env.run().delivery).toBeNull();
    expect(env.stages().find(s => s.stage === "review")?.verdict).toBe(corrected ? "fail" : null);
    expect(env.stages().at(-1)?.stage).toBe(corrected ? "review_fix" : "review");
  } finally { env.close(); }
});

it.each([null, "", "  "].flatMap(output => [true, false].map(pollFirst => ({ output, pollFirst }))))(
  "[9f2a369f22ce][5f5c2e1d84f1] confirms a completed review with output=$output pollFirst=$pollFirst", async ({ output, pollFirst }) => {
  const deliverAndCleanup = vi.fn(async () => RECEIPT);
  const scope = { kind: "turn", turnId: "review" };
  const text = "V2_STATUS: pass";
  let sentAt = 0;
  const bridge = createCoreBridgeService({
    sdk: { threads: {
      get: async () => ({ status: "idle" }),
      output: async () => ({ output }),
      events: { list: async () => [
        { type: "turn/completed", scope, createdAt: sentAt + 1, data: { status: "completed" } },
        { type: "item/completed", scope, createdAt: sentAt, data: { item: { type: "agentMessage", text } } },
      ] },
    } },
    onDispose: () => undefined,
  } as unknown as BbPluginApi);
  const env = driverWithAgents({
    delivery: { deliverAndCleanup },
    bridge: { inspectThreadCompletion: params => bridge.inspectThreadCompletion(params) },
  });
  try {
    await toReview(env);
    const thread = env.chat("review:");
    sentAt = env.now() + 1;
    if (pollFirst) {
      env.pass(60_000);
      await env.driver.reconcileRunningRuns();
      await env.driver.settled();
      expect(env.run().status).toBe("completed");
    } else {
      await env.driver.handleThreadIdle(thread, text + "\nV2_SUMMARY: Unrelated answer");
      await env.driver.settled();
      expect(deliverAndCleanup).not.toHaveBeenCalled();
      expect(env.stages().at(-1)).toMatchObject({ stage: "review", status: "running", verdict: null });
    }

    await env.driver.handleThreadIdle(thread, text);
    await env.driver.settled();
    expect(deliverAndCleanup).toHaveBeenCalledTimes(1);
    expect(env.run().status).toBe("completed");
  } finally { env.close(); }
});

it.each(["idle", "idle text only", "reconcile"] as const)("[e78845874641] ignores an interrupted first review on %s", async (via) => {
  const deliverAndCleanup = vi.fn(async () => RECEIPT);
  const output = "V2_STATUS: pass";
  const scope = { kind: "turn", turnId: "review" };
  let status = "interrupted";
  let sentAt = 0;
  const bridge = createCoreBridgeService({
    sdk: { threads: {
      get: async () => ({ status: "idle" }),
      output: async () => ({ output: via === "idle text only" && status === "interrupted" ? null : output }),
      events: { list: async () => [
        { type: "turn/completed", scope, createdAt: sentAt + 1, data: { status } },
        { type: "item/completed", scope, createdAt: sentAt, data: { item: { type: "agentMessage", text: output } } },
      ] },
    } },
    onDispose: () => undefined,
  } as unknown as BbPluginApi);
  const env = driverWithAgents({
    delivery: { deliverAndCleanup },
    bridge: { inspectThreadCompletion: params => bridge.inspectThreadCompletion(params) },
  });
  try {
    await toReview(env);
    const thread = env.chat("review:");
    sentAt = env.now() + 1;
    if (via === "reconcile") await env.driver.reconcileRunningRuns();
    else await env.driver.handleThreadIdle(thread, output);
    await env.driver.settled();
    expect(deliverAndCleanup).not.toHaveBeenCalled();
    expect(env.stages().at(-1)).toMatchObject({ stage: "review", status: "running", verdict: null });

    status = "completed";
    sentAt += 10;
    await env.driver.reconcileRunningRuns();
    await env.driver.settled();
    expect(deliverAndCleanup).toHaveBeenCalledTimes(1);
    expect(env.run().status).toBe("completed");
  } finally { env.close(); }
});

it.each(["interrupted", "text only", "corrected form"] as const)(
  "[1f82fdd18840] requires the refused review form on the next attempt: %s", async (reply) => {
    const deliverAndCleanup = vi.fn(async () => RECEIPT);
    let output = "V2_STATUS: pass";
    let lastActivityAt: number | null = null;
    const env = driverWithAgents({
      delivery: { deliverAndCleanup },
      bridge: { inspectThreadCompletion: async ({ threadId }) => ({
        threadId, state: "idle", output, error: null, lastActivityAt, activitySignal: "thread-events",
        ...(reply === "text only" ? { outputConfirmed: true } : {}),
      }) },
    });
    try {
      await toReview(env);
      const thread = env.chat("review:");
      expect((await env.driver.submitStageResult(thread, { ...fail, blockers: [] })).ok).toBe(false);
      await env.driver.handleThreadIdle(thread, output);
      await env.driver.settled();
      expect(env.chat("review:r0-2")).toBe(thread);
      lastActivityAt = env.now() + 1;
      if (reply === "text only") output += "\nV2_SUMMARY: New text, not a corrected form.";
      if (reply === "corrected form") expect((await env.driver.submitStageResult(thread, pass)).ok).toBe(true);
      await env.driver.reconcileRunningRuns();
      await env.driver.settled();
      expect(deliverAndCleanup).toHaveBeenCalledTimes(reply === "corrected form" ? 1 : 0);
      if (reply === "interrupted") {
        expect(env.stages().at(-1)).toMatchObject({ status: "running", verdict: null });
        await env.handIn("review:r0-2", fail);
        expect(env.stages().at(-1)?.stage).toBe("review_fix");
        expect(deliverAndCleanup).not.toHaveBeenCalled();
      }
      if (reply === "text only") expect(env.run().stopReason).toBe("review_unavailable");
    } finally { env.close(); }
  },
);

it("[58f7a06f778c] does not repair until the original checked tree has been restored", async () => {
  let restored = false;
  const tree = "b".repeat(40);
  const restore = vi.fn(async () => {
    if (!restored) throw new Error("Cannot restore");
    return { files: ["src/core.ts"], savedAs: "backup" };
  });
  const env = driverWithAgents({
    workspace: {
      prepare: async () => ({
        kind: "ready", own: { environmentId: "env-copy", workspacePath: "/work/copy", hostId: "host" },
        runWorkspace: runWorkspaceSchema.parse({
          mode: "own", sourcePath: "/work/project", repoRoot: "/work/project", worktreePath: "/work/copy",
          branchName: "feat/x", baseCommit: "a".repeat(40), startBranch: "main",
        }),
      }),
      restoreReviewedFiles: restore,
      release: async () => ({ released: true, reason: null }),
      releaseFinished: async () => ({}),
    },
    checks: { execute: async ({ stageKey }) => ({
      ok: true, summary: "Passed", reviewChange: {
        patchPath: "change.diff", baseCommit: "a".repeat(40), tree, round: stageKey.split(":")[1]!,
        fileCount: 1, added: 1, deleted: 0, files: [],
      },
    }) },
  });
  try {
    await toReview(env);
    await env.handIn("review:", fail);
    expect(restore).toHaveBeenCalledWith(expect.anything(), tree);
    expect(env.run()).toMatchObject({ status: "awaiting_human", stopReason: "workspace_failed", reviewFixCount: 0 });
    await env.driver.reconcileRunningRuns();
    await env.driver.controlRun({ runId: RUN_ID, action: "continue" }, "ui_owner_click");
    expect(env.run().status).toBe("awaiting_human");
    expect(env.continued).toHaveLength(0);
    restored = true;
    await env.driver.controlRun({ runId: RUN_ID, action: "continue" }, "ui_owner_click");
    expect(env.continued).toHaveLength(1);
    expect(env.stages().at(-1)?.stage).toBe("review_fix");
  } finally { env.close(); }
});

it.each(["{", '{"futureField":true}'])("[6264c134eb7c] stops only the run with unreadable writer data %s", async (data) => {
  const deliverAndCleanup = vi.fn(async () => RECEIPT);
  const env = driverWithAgents({ delivery: { deliverAndCleanup } });
  try {
    await toReview(env);
    const reader = env.chat("review:");
    await env.driver.submitStageResult(reader, pass);
    env.db.prepare("UPDATE v2_stages SET data_json = ? WHERE run_id = ? AND stage = 'code'").run(data, RUN_ID);
    await env.start({ runId: "other", threadId: "other-owner" });
    await env.driver.submitStageResult(env.chat("plan:", "other"), plan);
    if (data === "{") await env.driver.handleThreadIdle(reader, "Done.");
    await env.driver.reconcileRunningRuns();
    await env.driver.settled();
    expect(deliverAndCleanup).not.toHaveBeenCalled();
    expect(env.run().status).toBe("failed");
    expect(env.driver.getRun(RUN_ID)).toMatchObject({ kind: "v2", run: { status: "failed" } });
    expect(() => env.runs.listStages(RUN_ID)).toThrow();
    expect(v2RunCopies(env.runs).listRunsWithCopy().find(r => r.runId === RUN_ID)?.status).toBe("running");
    expect(env.stages("other").at(-1)?.stage).toBe("code");
  } finally { env.close(); }
});
