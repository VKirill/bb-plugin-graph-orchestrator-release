import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { handoffWaveTaskSchema, type HandoffWaveTask } from "@/src/contracts/handoff-schemas";
import { livePageSchema, type LivePageAnswer } from "@/src/contracts/run-workspace-schemas";
import {
  afterLook, cardsToWaveTasks, LIVE_CHECK_WINDOW_MS, liveCheckNotice, newLiveChecks, type GitDeliveryReceipt,
} from "@/src/modules/execution-pool";
import {
  createAutonomyLedgerSqliteRepo, createHandoffDriverService, createHandoffSqliteRepo,
} from "@/src/modules/execution-pool/server";
import { readLivePageOnHost } from "@/src/modules/execution-pool/server/host";
import { complete } from "./fixtures/forms";
import { sectionAt } from "./fixtures/sections";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const PAGE = { url: "https://shop.invalid/price", expect: "990 ₽ в месяц" };
const LOOK = "Откройте страницу цен: у тарифа стоит 990 ₽.";

function task(nodeId: string, live?: HandoffWaveTask["live"]): HandoffWaveTask {
  return {
    nodeId, title: nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn: [],
    ...(live === undefined ? {} : { live }),
  };
}

describe("what is looked at after delivery", () => {
  const plan = { waveTasks: [task("K1", { look: LOOK, page: PAGE }), task("K2", { look: LOOK }), task("K3")] };
  const answer = (result: LivePageAnswer["result"], status: number | null = 404): LivePageAnswer => ({ result, status, detail: "404" });
  const before = (result: LivePageAnswer["result"], status?: number) => new Map([["K1", answer(result, status)]]);
  const states = (merged: boolean, pages: ReadonlyMap<string, LivePageAnswer> = before("absent")) =>
    newLiveChecks(plan, merged, pages).map(({ nodeId, state }) => nodeId + " " + state);

  it("lets the program look only where that can prove something", () => {
    expect(states(true)).toEqual(["K1 waiting", "K2 for_owner"]);
    expect(states(false)).toEqual(["K1 for_owner", "K2 for_owner"]);
    for (const pages of [before("shown"), before("unknown"), new Map()]) expect(states(true, pages)).toEqual(["K1 for_owner", "K2 for_owner"]);
  });

  it("waits for the rollout and does not blame the work for a page nobody could open", () => {
    const [check] = newLiveChecks(plan, true, before("absent"));
    expect(afterLook(check!, answer("absent"), LIVE_CHECK_WINDOW_MS - 1).state).toBe("waiting");
    expect(afterLook(check!, answer("absent"), LIVE_CHECK_WINDOW_MS).state).toBe("not_seen");
    expect(afterLook(check!, answer("unknown"), LIVE_CHECK_WINDOW_MS).state).toBe("for_owner");
    expect(afterLook(check!, answer("shown"), 0).state).toBe("seen");
    expect(liveCheckNotice(afterLook(check!, answer("shown"), 0))).toBeNull();
    expect(liveCheckNotice(afterLook(check!, answer("absent"), LIVE_CHECK_WINDOW_MS))?.body).toBe(LOOK + " 404");
  });

  it("carries the field from a card into the plan and refuses an address with a login", () => {
    const [stored] = cardsToWaveTasks([{
      id: "K1", result: "The price is right", doneWhen: [{ text: "990" }], files: ["src/price.ts"], newFiles: [], readFirst: [], doNot: [],
      dependsOn: [], live: { look: LOOK, page: PAGE },
    }]);
    expect(handoffWaveTaskSchema.parse(stored).live).toEqual({ look: LOOK, page: PAGE });
    for (const url of ["https://user:word@shop.invalid/", "file:///etc/hosts", "shop.invalid"]) {
      expect(livePageSchema.safeParse({ url, expect: "x" }).success).toBe(false);
    }
  });
});

it("reads a real page as a visitor and tells an answer from no answer", async () => {
  let body = "<p>890 ₽ в месяц</p>";
  let status = 200;
  const server = createServer((_request, response) => {
    response.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const page = { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`, expect: PAGE.expect };
  const look = async () => (await readLivePageOnHost(page)).result;
  try {
    expect(await look()).toBe("absent");
    for (const shown of ["<p>990 ₽\n   в месяц</p>", "<p><b>990</b>&nbsp;₽ в&#160;месяц</p>"]) {
      body = shown;
      expect(await look()).toBe("shown");
    }
    // A price that is only in the data of the page may not be the one a visitor sees.
    body = "<p>890 ₽ в месяц</p><script>const next = '990 ₽ в месяц';</script>";
    expect(await look()).toBe("unknown");
    // A shop that is closed or out of order does not prove that the price is missing; an address without a page does.
    body = "<p>Come back later</p>";
    for (const [answer, result] of [[500, "unknown"], [503, "unknown"], [403, "unknown"], [404, "absent"], [410, "absent"]] as const) {
      status = answer;
      expect(await look()).toBe(result);
    }
    status = 200;
    body = "<p>" + "long ".repeat(1_000_000) + "</p><p>990 ₽ в месяц</p>";
    expect(await look()).toBe("unknown");
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  expect(await look()).toBe("unknown");
});

describe("a delivered run", () => {
  function setUp(showsAfterMs: number) {
    const db = new Database(":memory:");
    cleanups.push(() => db.close());
    let now = 1_700_000_000_000;
    let deliveredAt = Number.POSITIVE_INFINITY;
    const bb = {
      storage: {
        database: () => db,
        migrate: (target: Database.Database, statements: readonly string[]) => {
          for (const statement of statements) target.exec(statement);
        },
      },
    } as unknown as BbPluginApi;
    const handoffRepo = createHandoffSqliteRepo(bb, { db, nowFn: () => now });
    handoffRepo.migrate();
    const ledger = createAutonomyLedgerSqliteRepo(bb, { db, nowFn: () => now });
    const notices: string[] = [];
    const chat = { closed: false };
    let events = 0;
    let threads = 0;
    const receipt: GitDeliveryReceipt = {
      ok: true, skipped: false, branchName: "feat/x", baseBranch: "main", commitSha: "a".repeat(40), pushed: true, prUrl: null,
      prCommented: false, mergedToBase: true, branchDeleted: true, worktreeCleaned: true, summary: "merged",
    };
    const driver = createHandoffDriverService({
      handoffRepo, autonomyLedgerRepo: ledger, nowFn: () => now,
      executionPoolService: {
        spawnRoleThread: ({ role }: { role: string }) => {
          threads += 1;
          return Promise.resolve({
            ok: true, role, threadId: "thr-" + String(threads), reused: false, policyEnforcement: "stock-advisory",
            via: "stock-sqlite-key", providerId: "codex", model: "m", reasoningLevel: "high",
          });
        },
      } as never,
      coreBridgeService: {
        notifyThread: ({ title }: { title: string }) => {
          if (chat.closed) return Promise.resolve({ delivered: false, via: "vk-system-notice" });
          notices.push(title);
          return Promise.resolve({ delivered: true, via: "vk-system-notice" });
        },
        publishRealtime: () => { events += 1; },
      } as never,
      runStage0Check: () => Promise.resolve({ ok: true, summary: "green" }),
      deliverAndCleanup: () => {
        deliveredAt = now;
        return Promise.resolve(receipt);
      },
      readLivePage: () => Promise.resolve({ result: now >= deliveredAt + showsAfterMs ? "shown" : "absent", status: 200, detail: "The page answered 200." }),
    });
    const checks = () => handoffRepo.getPipelineByRunId("run-live")?.liveChecks?.map(({ state }) => state);
    const finish = async (): Promise<void> => {
      await driver.startPipeline({
        runId: "run-live", projectId: "proj", routeKind: "fix", workType: "backend", title: "Fix the price", goal: "Fix the price in src/K1.ts.",
        workspaceRoot: "/work/project", hostId: "host", parentThreadId: "thr-owner", waveTasks: [task("K1", { look: LOOK, page: PAGE })],
      });
      for (let done = 0; done < threads; done += 1) {
        const threadId = "thr-" + String(done + 1);
        const stage = handoffRepo.findStageThreadByThreadId(threadId)?.stage;
        expect(driver.submitStageResult(threadId, complete(handoffRepo, threadId, {
          status: "pass", summary: "Done.", ...(stage === "review_fanout" ? { findings: [] } : {}), ...(stage === "merge_judge" ? { lane: "green" as const } : {}),
        }))).toMatchObject({ ok: true });
        await driver.handleThreadIdle({ threadId, lastAssistantText: "Done." });
      }
      expect(handoffRepo.getPipelineByRunId("run-live")?.status).toBe("completed");
    };
    const lookAfter = async (ms: number): Promise<void> => {
      now += ms;
      await driver.reconcileRunningPipelines();
    };
    const trust = () => ledger.getTrackRecord(sectionAt("/work/project", "proj"), "backend", "low");
    return { finish, checks, lookAfter, notices, chat, trust, events: () => events, pass: (ms: number) => { now += ms; }, sweepTwice: () => Promise.all([driver.reconcileRunningPipelines(), driver.reconcileRunningPipelines()]) };
  }

  it("is looked up on the running product until the change is there", async () => {
    const run = setUp(5 * 60_000);
    await run.finish();
    expect(run.checks()).toEqual(["waiting"]);
    await run.lookAfter(60_000);
    expect(run.checks()).toEqual(["waiting"]);
    // Nobody knows yet whether it arrived, so the next run is not trusted more because of it.
    expect(run.trust()).toBeNull();
    const events = run.events();
    await run.lookAfter(5 * 60_000);
    expect(run.checks()).toEqual(["seen"]);
    expect(run.events()).toBeGreaterThan(events);
    expect(run.notices.filter((title) => title.includes("K1"))).toEqual([]);
    expect(run.trust()?.cleanStreak).toBe(1);
  });

  it("tells the owner once when the change does not show up, and earns no trust", async () => {
    const run = setUp(Number.POSITIVE_INFINITY);
    await run.finish();
    run.chat.closed = true;
    await run.lookAfter(LIVE_CHECK_WINDOW_MS);
    expect(run.checks()).toEqual(["not_seen"]);
    run.chat.closed = false;
    await run.lookAfter(LIVE_CHECK_WINDOW_MS);
    await run.lookAfter(LIVE_CHECK_WINDOW_MS);
    expect(run.notices.filter((title) => title.includes("K1"))).toEqual(["K1 is delivered, but not visible live"]);
    expect(run.trust()).toMatchObject({ cleanStreak: 0, totalFailures: 1 });
  });

  it("is judged once when two looks meet", async () => {
    const run = setUp(Number.POSITIVE_INFINITY);
    await run.finish();
    await run.lookAfter(LIVE_CHECK_WINDOW_MS - 1);
    await run.lookAfter(0);
    expect(run.checks()).toEqual(["waiting"]);
    run.pass(1);
    await run.sweepTwice();
    expect(run.notices.filter((title) => title.includes("K1"))).toHaveLength(1);
    expect(run.trust()?.totalFailures).toBe(1);
  });
});
