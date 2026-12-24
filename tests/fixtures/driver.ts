import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { HandoffStartPipelineCallInput } from "@/src/contracts/handoff-schemas";
import type { StageResultInput, StageResultOutput } from "@/src/contracts/stage-result-schemas";
import type { GitDeliveryReceipt } from "@/src/modules/execution-pool";
import {
  createAutonomyLedgerSqliteRepo, createHandoffDriverService, createHandoffSqliteRepo, type HandoffDriverServiceDeps,
} from "@/src/modules/execution-pool/server";

import { complete } from "./forms";

export const RUN_ID = "run-invented";

/** Three modules, so more than one cohesive slice: a feature with this goal gets an architect. */
export const GOAL_THAT_NEEDS_A_PLAN = "Repair the sum in src/sum.ts, api/list.ts and web/page.ts.";

export const RECEIPT: GitDeliveryReceipt = {
  ok: true, skipped: false, branchName: "feat/x", baseBranch: "main", commitSha: "a".repeat(40), pushed: true, prUrl: null, prCommented: false,
  mergedToBase: false, branchDeleted: false, worktreeCleaned: true, summary: "Git delivery: pushed feat/x",
};

/** The driver with a real database, agents that only exist as rows, and a clock that moves by hand. */
export function driverWithAgents(deps: Partial<HandoffDriverServiceDeps> = {}) {
  const db = new Database(":memory:");
  let now = 1_700_000_000_000;
  const nowFn = () => (now += 1);
  const bb = {
    storage: {
      database: () => db,
      migrate: (target: Database.Database, statements: readonly string[]) => { for (const statement of statements) target.exec(statement); },
    },
  } as unknown as BbPluginApi;
  const repo = createHandoffSqliteRepo(bb, { db, nowFn });
  repo.migrate();
  const ledger = createAutonomyLedgerSqliteRepo(bb, { db, nowFn });
  const prompts = new Map<string, string>();
  /** Under which chat each agent stands in the list of BB. */
  const chatsAbove = new Set<string | undefined>();
  const notices: { title: string; body: string }[] = [];
  const driver = createHandoffDriverService({
    handoffRepo: repo, autonomyLedgerRepo: ledger, nowFn,
    executionPoolService: {
      spawnRoleThread: ({ role, prompt, parentThreadId }: { role: string; prompt: string; parentThreadId?: string }) => {
        chatsAbove.add(parentThreadId);
        const threadId = "thr-" + String(prompts.size + 1);
        prompts.set(threadId, prompt);
        return Promise.resolve({ ok: true, role, threadId, reused: false, policyEnforcement: "stock-advisory", via: "stock-sqlite-key" });
      },
    } as never,
    coreBridgeService: {
      notifyThread: ({ title, body }: { title: string; body: string }) => {
        notices.push({ title, body });
        return Promise.resolve({ delivered: true, via: "vk-system-notice" });
      },
      publishRealtime: () => undefined,
    } as never,
    runStage0Check: () => Promise.resolve({ ok: true, summary: "STAGE0 check=test exit=0" }),
    deliverAndCleanup: () => Promise.resolve(RECEIPT),
    ...deps,
  });
  const pipeline = () => repo.getPipelineByRunId(RUN_ID)!;
  const threads = () => repo.listStageThreads(pipeline().pipelineId);
  /** The chat of this stage key, for example `review_fanout:r0:code-critic`. */
  const chat = (stageKey: string) => {
    const threadId = threads().filter((thread) => thread.stageKey === stageKey).at(-1)?.threadId;
    if (threadId === undefined) throw new Error("no chat for " + stageKey + " among " + threads().map((thread) => thread.stageKey).join(", "));
    return threadId;
  };
  const submit = (stageKey: string, form: Partial<StageResultInput>): StageResultOutput =>
    driver.submitStageResult(chat(stageKey), { status: "pass", summary: "Done.", ...form });
  return {
    db, repo, ledger, driver, notices, chatsAbove, pipeline, threads, chat, submit,
    keys: () => threads().map(({ stageKey }) => stageKey),
    prompt: (stageKey: string) => prompts.get(chat(stageKey))!,
    pass: (ms: number) => { now += ms; },
    start: (input: Partial<HandoffStartPipelineCallInput> = {}) => driver.startPipeline({
      runId: RUN_ID, projectId: "proj", routeKind: "fix", workType: "backend", title: "Invented run", goal: "Repair the sum in src/sum.ts.",
      workspaceRoot: "/work/project", hostId: "host", parentThreadId: "thr-owner", ...input,
    }),
    /** Hands the form in, which has to be taken, and ends the chat. */
    handIn: async (stageKey: string, form: Partial<StageResultInput> = {}): Promise<void> => {
      const threadId = chat(stageKey);
      const answer = submit(stageKey, complete(repo, threadId, form));
      if (!answer.ok) throw new Error(answer.message);
      await driver.handleThreadIdle({ threadId, lastAssistantText: "Done." });
    },
    close: () => { db.close(); },
  };
}
