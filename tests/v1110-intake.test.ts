import type { BbPluginApi } from "@get-bb/plugin-sdk";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { handoffTaskCardSchema, type HandoffRoutePlan, type HandoffTaskCard } from "@/src/contracts/handoff-schemas";
import type { ReviewChange } from "@/src/contracts/run-workspace-schemas";
import {
  buildRoutePlan,
  cardProblems,
  cardsToWaveTasks,
  changeStayedTiny,
  evaluateHandoffAutoTriage,
  handoffOwnsPathsOverlap,
  matchesRiskZone,
  pathsCardsRelyOn,
  reviewersForRoutePlan,
  riskTagsOfPaths,
  riskTierOfRun,
  taskSizeProblems,
  validateHandoffWaveTaskGraph,
} from "@/src/modules/execution-pool";
import { createHandoffDriverService, createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";

const ZONES = ["**/auth/**", "AGENTS.md", "src/**/vault/**"];

function card(id: string, extra: Record<string, unknown> = {}): HandoffTaskCard {
  return handoffTaskCardSchema.parse({ id, result: "Result of " + id, doneWhen: [{ text: "Works" }], files: ["src/" + id + ".ts"], ...extra });
}

function triage(goal: string, extra: Partial<Parameters<typeof evaluateHandoffAutoTriage>[0]> = {}) {
  return evaluateHandoffAutoTriage({
    requestedRouteKind: "fix", requestedWorkType: "backend", title: "Invented task", goal, slopFreeZones: ZONES, ...extra,
  });
}

function change(paths: string[], extra: Partial<ReviewChange> = {}): ReviewChange {
  return {
    patchPath: ".graph-orchestrator/change.patch", baseCommit: "a".repeat(40), tree: "b".repeat(40), round: "r0",
    fileCount: paths.length, added: 1, deleted: 0, files: paths.map((path) => ({ path, added: 5, deleted: 1, omitted: false })), ...extra,
  };
}

const plan = (extra: Partial<HandoffRoutePlan> = {}): HandoffRoutePlan =>
  ({ version: 1, size: "tiny", researchRays: [], reviewers: ["code-critic"], riskZones: ZONES, ...extra });

describe("cards that belong together", () => {
  it("are ordered quickly even when every card waits for all earlier ones", () => {
    const ids = Array.from({ length: 60 }, (_, index) => "K" + String(index));
    const started = performance.now();
    const tasks = cardsToWaveTasks(ids.map((id, index) => card(id, { dependsOn: ids.slice(0, index) })));
    expect(tasks.map((task) => task.waveIndex)).toEqual(ids.map((_, index) => index));
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("wait for the card that creates a file they use", () => {
    const creator = card("B", { files: [], newFiles: ["src/future.ts"] });
    const uses = { files: ["src/a.ts"], readFirst: ["src/future.ts:1 Future"] };
    expect(cardProblems([card("A", { files: ["src/future.ts"] }), creator]).join())
      .toContain("A uses src/future.ts, which B creates: add B to dependsOn of A");
    expect(cardProblems([card("A", uses), creator]).join()).toContain("add B to dependsOn of A");
    expect(cardProblems([card("A", { files: ["src/future.ts"] }), { ...creator, dependsOn: ["A"] }]).join())
      .toContain("turn the order of the two around");
    expect(cardProblems([card("A", { ...uses, dependsOn: ["M"] }), card("M", { dependsOn: ["B"] }), creator])).toEqual([]);
  });

  it("cannot both create one file, whatever its spelling", () => {
    for (const [first, second] of [["src/New.ts", "src/./New.ts"], ["src/File.ts", "src/file.ts"], ["src/x.ts", "src\\x.ts"]] as const) {
      expect(handoffOwnsPathsOverlap([first], [second])).toBe(true);
      expect(cardProblems([card("A", { files: [], newFiles: [first] }), card("B", { files: [], newFiles: [second] })]).join())
        .toContain("A and B both create");
    }
    expect(handoffOwnsPathsOverlap(["src/app/[id].tsx"], ["src/app/list.tsx"])).toBe(false);
    expect(handoffOwnsPathsOverlap(["src/app/**"], ["src/app/list.tsx"])).toBe(true);
  });

  it("may name files with brackets, spaces and a hash", () => {
    const [task] = cardsToWaveTasks([card("A", { files: ["src/app/[id]/page.tsx"] })]);
    expect(taskSizeProblems(task!)).toEqual([]);
    expect(taskSizeProblems({ ...task!, ownsPaths: ["src/*.ts"] }).join()).toContain("name the files instead of a pattern");
    expect(pathsCardsRelyOn([card("A", {
      files: ["src/app/[id]/page.tsx", "docs/How To.md"],
      readFirst: ["docs/How To.md:10 details", "docs/V2#Guide.md:1", "src/a.test.ts:40 helper", "see how lists do it in src/b.ts", "src/lib/", "C:\\x"],
    })])).toEqual(["src/app/[id]/page.tsx", "docs/How To.md", "docs/V2#Guide.md", "src/a.test.ts"]);
  });

  it("are refused when they could not be stored", () => {
    const names = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => "src/" + prefix + String(index) + ".ts");
    const rename = card("A", { files: names("a", 101), newFiles: names("b", 100), sizeException: "One rename through the whole project" });
    expect(cardProblems([rename]).join()).toContain("A cannot be stored: files and newFiles");
    expect(cardProblems([card("A", { result: "   " })]).join()).toContain("A cannot be stored: result");
  });
});

describe("the order of a plan", () => {
  it("is broken when a task waits for a later wave", () => {
    const [a, b] = cardsToWaveTasks([card("A"), card("B")]);
    expect(validateHandoffWaveTaskGraph([{ ...a!, dependsOn: ["B"] }, { ...b!, waveIndex: 1 }]).join())
      .toContain("A in wave 0 depends on B, which runs only in wave 1");
    expect(validateHandoffWaveTaskGraph([{ ...a!, dependsOn: ["B"] }, b!])).toEqual([]);
  });
});

describe("files named in a request", () => {
  it("count without a folder and with Windows separators", () => {
    const six = triage("Fix auth.ts, billing.ts, index.ts, main.ts, api.ts and user.ts.");
    expect(six).toMatchObject({ effectiveRouteKind: "feature", routeSize: "large", riskTier: "high" });
    expect(triage("Fix src\\auth.ts and src\\zone.ts").knownPaths).toEqual(["src/auth.ts", "src/zone.ts"]);
    expect(triage("Fix src/app/[id]/page.tsx, see [src/a.ts](src/a.ts).").knownPaths).toEqual(["src/app/[id]/page.tsx", "src/a.ts"]);
  });

  it("count once, and products or documents to read are no files to change", () => {
    const decision = triage("Fix src/lib/list.ts: list.ts fails on Node.js 24. Follow AGENTS.md and docs/auth/rules.md, see e.g. v1.2 and package.json.");
    expect(decision.knownPaths).toEqual(["src/lib/list.ts", "docs/auth/rules.md"]);
    expect(decision).toMatchObject({ routeSize: "tiny", signals: { highRiskHits: [] } });
  });
});

describe("risk of the real change", () => {
  it("sees zones across folders and protected documents", () => {
    expect(matchesRiskZone("src/lib/vault/index.ts", "src/**/vault/**")).toBe(true);
    expect(matchesRiskZone("src/vault/index.ts", "src/**/vault/**")).toBe(true);
    expect(matchesRiskZone("lib/vault/index.ts", "src/**/vault/**")).toBe(false);
    expect(matchesRiskZone("src/authors/list.ts", "**/auth/**")).toBe(false);
    expect(matchesRiskZone("src/a.ts", "**")).toBe(false);
    expect(riskTagsOfPaths(["AGENTS.md", "tests/auth/login.test.ts"], ZONES)).toEqual(["zone:AGENTS.md"]);
    expect(riskTagsOfPaths(["package-lock.json"], ["package-lock.json"])).toEqual(["zone:package-lock.json"]);
    expect(changeStayedTiny(plan(), change(["src/lib/vault/index.ts"]))).toBe(false);
  });

  it("counts moved files and files beyond the list", () => {
    const moved = change(["src/gate.ts"], { otherPaths: ["src/auth/gate.ts"], otherPathCount: 1 });
    expect(reviewersForRoutePlan(plan(), moved)).toEqual(["code-critic"]);
    expect(riskTierOfRun({ riskTier: "low", routePlan: plan(), reviewChange: moved })).toBe("high");
    expect(changeStayedTiny(plan(), change(["src/gate.ts"], { otherPaths: ["src/old.ts"], otherPathCount: 1 }))).toBe(true);
    const unseen = change(["src/a.ts"], { fileCount: 1500, otherPaths: ["src/b.ts"], otherPathCount: 1499 });
    expect(changeStayedTiny(plan(), unseen)).toBe(false);
    expect(reviewersForRoutePlan(plan(), unseen)).toEqual(["code-critic"]);
  });

  it("has one reviewer for a change of styles, with or without logic", () => {
    const styles = buildRoutePlan({
      routeKind: "fix", workType: "frontend-design", size: "tiny", knownPaths: ["src/a.css"], riskTags: [], riskZones: [], researchRays: [],
    })!;
    expect(styles.reviewers).toEqual(["code-critic"]);
    expect(reviewersForRoutePlan(styles, change(["src/a.css", "src/a.test.ts"]))).toEqual(["code-critic"]);
    expect(reviewersForRoutePlan(styles, change(["src/a.css", "src/main.ts"]))).toEqual(["code-critic"]);
  });
});

describe("the start of a run", () => {
  function setup(slopFreeZones: string[] = ZONES) {
    const db = new Database(":memory:");
    const repo = createHandoffSqliteRepo({
      storage: {
        database: () => db,
        migrate: (target: Database.Database, statements: readonly string[]) => { for (const sql of statements) target.exec(sql); },
      },
    } as unknown as BbPluginApi);
    repo.migrate();
    let count = 0;
    const driver = createHandoffDriverService({
      handoffRepo: repo,
      executionPoolService: {
        spawnRoleThread: vi.fn().mockImplementation(async (args: { role: string }) =>
          ({ ok: true, role: args.role, threadId: "thr-" + String(++count), reused: false, policyEnforcement: "stock-advisory", via: "stock-sqlite-key" })),
      },
      coreBridgeService: { notifyThread: vi.fn(async () => ({ delivered: true, via: "vk-system-notice" as const })), publishRealtime: vi.fn() },
      runStage0Check: vi.fn(async () => ({ ok: true, summary: "checked", blockers: [], reviewChange: change(["src/auth.ts"]) })),
      getSettings: () => ({ slopFreeZones }),
    });
    return { db, repo, driver };
  }
  const start = { runId: "run-intake", projectId: "proj-invented", routeKind: "fix" as const, title: "Fix", goal: "Fix src/a.ts." };

  it("treats code as code although the request came as documentation", async () => {
    const { db, driver } = setup();
    const { pipeline } = await driver.startPipeline({
      ...start, routeKind: "docs", workType: "research-docs", cards: [card("K1", { files: ["README.md", "src/auth.ts"], workType: "backend" })],
    });
    expect(pipeline).toMatchObject({ routeKind: "feature", workType: "backend", riskTier: "high" });
    expect(pipeline?.routePlan?.reviewers).toEqual(["code-critic"]);
    db.close();
  });

  it("stores any number of risk zones", async () => {
    const { db, repo, driver } = setup(Array.from({ length: 300 }, (_, index) => "zone" + String(index) + "/**"));
    expect(await driver.startPipeline(start)).toMatchObject({ ok: true });
    expect(repo.listPipelines({ status: "running" })).toHaveLength(1);
    db.close();
  });

  it("leaves nothing behind when a run cannot be read back", async () => {
    const { db, repo, driver } = setup();
    const broken = { nodeId: "one", title: "", prompt: "Do it", waveIndex: 0, ownsPaths: ["src/a.ts"], dependsOn: [] };
    await driver.startPipeline(start);
    const { pipelineId, ...stored } = repo.getPipelineByRunId("run-intake")!;
    expect(pipelineId).not.toBe("");
    expect(() => repo.createPipeline({ ...stored, runId: "run-broken", waveTasks: [broken] })).toThrow();
    expect(repo.listPipelines()).toHaveLength(1);
    db.close();
  });
});
