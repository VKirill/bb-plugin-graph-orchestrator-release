import { mkdtempSync, realpathSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handoffPipelineRecordSchema, type HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import type { ProjectSettings } from "@/src/contracts/pm-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { buildHierarchicalStagePrompt, buildRoutePlan, effectiveReviewCriticKinds, riskTagsOfPaths } from "@/src/modules/execution-pool";
import { createExecutionHostClientRepo } from "@/src/modules/execution-pool/server";
import { inspectCarefulPathsOnHost } from "@/src/modules/execution-pool/server/host";
import { ownCarefulPaths, setupProgressOf } from "@/src/modules/pm-room";
import { createPmRoomService, createSettingsKvRepo, createSettingsService, DEFAULT_ORCHESTRATOR_SETTINGS, type PmHostCaller } from "@/src/modules/pm-room/server";
import { inspectProjectRulesOnHost, inspectRepoGroundingOnHost, writePmPlanningArtifactsOnHost } from "@/src/modules/pm-room/server/host";
import { driverWithAgents } from "./fixtures/driver";
import { sectionAt } from "./fixtures/sections";
import { repositoryWith } from "./support/projects";
import { copyReady } from "./support/ready-copy";
import { cardInMemory } from "./support/project-card";

const COMMON = DEFAULT_ORCHESTRATOR_SETTINGS.slopFreeZones;

/** One reviewer reads every code run; on a costly place its instructions also tell it to look for attacks. */
function readsForSecurity(pipeline: HandoffPipelineRecord): boolean {
  return effectiveReviewCriticKinds(pipeline).join() === "code-critic" &&
    buildHierarchicalStagePrompt("review_fanout", pipeline, { criticKind: "code-critic" }).includes("auth bypass, path traversal");
}

describe("the places a project has beyond the others", () => {
  it.each<[string, Partial<ProjectSettings>, string[]]>([
    ["what a setup marked, whether the own settings hold or not", { isOwn: false, carefulPaths: ["src/money/**"] }, ["src/money/**"]],
    ["also one that every project has: it was chosen here", { carefulPaths: [COMMON[0]!] }, [COMMON[0]!]],
    ["what the owner wrote into the own list by hand", { isOwn: true, changes: { slopFreeZones: [...COMMON, "src/own/**"] }, carefulPaths: ["src/money/**"] }, ["src/money/**", "src/own/**"]],
    ["not that list while it is switched off", { isOwn: false, changes: { slopFreeZones: ["src/own/**"] } }, []],
    ["nothing", {}, []],
  ])("%s", (_case, own, expected) => {
    expect(ownCarefulPaths(COMMON, { isOwn: false, changes: {}, carefulPaths: [], ...own })).toEqual(expected);
  });
});

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "go-")));
  copyReady(root, repositoryWith, {
    "src/money/prices.ts": "export const price = 990;\n", "src/money/prices.test.ts": "price;\n", "src/moneybox.ts": "export {};\n", "src/pages/home.ts": "export {};\n",
  });
});
afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));

function setUp(whileFilesAreWritten: () => Promise<unknown> = async () => undefined) {
  const kept = new Map<string, unknown>();
  const bridge = {
    kvGet: async (key: string) => kept.get(key), kvSet: async (key: string, value: unknown) => { kept.set(key, value); }, publishRealtime: () => undefined,
  } as unknown as CoreBridgeService;
  const settingsService = createSettingsService({ settingsKvRepo: createSettingsKvRepo({ coreBridgeService: bridge }), coreBridgeService: bridge });
  const service = createPmRoomService({ projectCardService: cardInMemory(),
    pmSqliteRepo: {} as never, codeIntelRepo: {} as never, nowFn: () => 1_700_000_000_000, settingsService, coreBridgeService: bridge,
    memoryHubService: { syncProjectWiki: async () => ({}) } as never,
    callHost: { inspectRepoGrounding: inspectRepoGroundingOnHost, inspectProjectRules: inspectProjectRulesOnHost, writePmPlanningArtifacts: async (input: Parameters<typeof writePmPlanningArtifactsOnHost>[0]) => { await whileFilesAreWritten(); return writePmPlanningArtifactsOnHost(input); } } as unknown as PmHostCaller,
    checkArchitecture: () => Promise.reject(new Error("nobody asked for the architecture")),
    inspectCarefulPaths: (input) => inspectCarefulPathsOnHost(input),
  });
  const ask = (extra: object) => service.onboardProject({ projectId: "P", workspaceRoot: root, hostId: "h", primaryGoal: "Sell tickets", ...extra } as Parameters<typeof service.onboardProject>[0]);
  return { ask, settingsService, passport: () => service.getProjectPassport({ projectId: "P", workspaceRoot: root, hostId: "h" }) };
}
const here = () => sectionAt(realpathSync.native(root), "P", "h");
const MONEY = [{ words: "Оплата и баланс", paths: ["src/money/**"] }];

describe("a setup that names where a mistake costs most", () => {
  it("shows the files first and changes nothing, then every run in this project is checked harder there", async () => {
    const { ask, settingsService, passport } = setUp();
    const seen = await ask({ preview: true, carefulPlaces: MONEY });
    expect(seen.carefulPlaces).toEqual([{ words: "Оплата и баланс", paths: [{ path: "src/money/**", fileCount: 1, files: ["src/money/prices.ts"] }] }]);
    expect((await settingsService.getProjectSettings(here())).isOwn).toBe(false);

    await ask({ carefulPlaces: MONEY });
    const zones = (await settingsService.getSettings(here())).slopFreeZones;
    expect(zones).toEqual([...COMMON, "src/money/**"]);
    expect((await settingsService.getSettings(sectionAt("/work/other"))).slopFreeZones).toEqual(COMMON);
    expect((await passport()).carefulPaths).toEqual(["src/money/**"]);
    const isChecked = (file: string) => readsForSecurity(handoffPipelineRecordSchema.parse({
      pipelineId: "hp-places", runId: "run-places", projectId: "P", environmentId: null, workspaceRoot: null, hostId: null, parentThreadId: null,
      routeKind: "fix", workType: "backend", title: "Prices", goal: "Change the prices.", qualityLoopMode: "blockers-only", maxFixRounds: 2,
      autoEscalateFailures: 2, maxParallelWorkers: 1, pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "review_fanout",
      status: "running", fixRound: 0, currentWaveIndex: 0, error: null, createdAt: 1, updatedAt: 1, completedAt: null,
      waveTasks: [{ nodeId: "a", title: "A", prompt: "Do it.", waveIndex: 0, ownsPaths: [file], dependsOn: [] }],
      routePlan: buildRoutePlan({
        routeKind: "fix", workType: "backend", size: "tiny", knownPaths: [file], riskTags: riskTagsOfPaths([file], zones), riskZones: zones, researchRays: [],
      }),
    }));
    expect(isChecked("src/money/prices.ts")).toBe(true);
    expect(isChecked("src/moneybox.ts")).toBe(false);
  });

  it.each([true, false])("refuses a path that covers nothing and writes nothing (preview: %s)", async (preview) => {
    const { ask, settingsService } = setUp();
    const places = [...MONEY, { words: "Заказы", paths: ["src/orders/**", "**"] }];
    await expect(ask({ preview, carefulPlaces: places })).rejects.toThrow(/src\/orders\/\*\* \(Заказы\), \*\* \(Заказы\)/);
    expect((await settingsService.getProjectSettings(here())).isOwn).toBe(false);
    expect(existsSync(join(root, ".orchestrator"))).toBe(false);
  });

  it("never touches the switch of the own settings, also when the owner turns it while the files are written", async () => {
    const direct = { gitDelivery: { deliveryTarget: "merge-to-main-and-push" as const } };
    const { ask, settingsService, passport } = setUp(() => settingsService.updateProjectSettings({ section: here(), isOwn: false }));
    await settingsService.updateProjectSettings({ section: here(), isOwn: true, changes: direct });
    expect((await ask({ carefulPlaces: MONEY })).notApplied.join()).not.toContain("carefulPlaces");
    // What the owner has switched off stays off, and the places hold all the same.
    expect(await settingsService.getProjectSettings(here())).toMatchObject({ isOwn: false, changes: direct });
    const now = await settingsService.getSettings(here());
    expect(now.gitDelivery?.deliveryTarget).toBe("open-pr");
    expect(now.slopFreeZones).toEqual([...COMMON, "src/money/**"]);
    expect((await passport()).carefulPaths).toEqual(["src/money/**"]);
  });

  it("leaves the common list to the owner: what is added there later counts here too, and a second setup adds to the first", async () => {
    const { ask, settingsService } = setUp();
    await ask({ carefulPlaces: MONEY });
    await ask({ carefulPlaces: [{ words: "Главная", paths: ["src/pages/**", "src/money/**"] }] });
    await settingsService.updateSettings({ slopFreeZones: ["src/new/**"] });
    expect((await settingsService.getSettings(here())).slopFreeZones).toEqual(["src/new/**", "src/money/**", "src/pages/**"]);
    await settingsService.updateProjectSettings({ section: here(), reset: true });
    expect((await settingsService.getSettings(here())).slopFreeZones).toEqual(["src/new/**"]);
  });

  it("is done with a place that every project has as well", async () => {
    const { ask, passport } = setUp();
    mkdirSync(join(root, "billing"));
    writeFileSync(join(root, "billing", "sums.ts"), "export {};\n");
    await ask({ carefulPlaces: [{ words: "Счета", paths: ["billing/**"] }] });
    expect((await passport()).carefulPaths).toEqual(["billing/**"]);
    expect(setupProgressOf(await passport()).steps.find(({ id }) => id === "careful")!.state).toBe("done");
  });

  it.each(["../other/**", "/etc", "C:\\work", "~/x"])("takes no path outside of the project: %s", async (path) => {
    await expect(setUp().ask({ preview: true, carefulPlaces: [{ words: "Оплата", paths: [path] }] })).rejects.toThrow(/relative to the project/);
  });
});

describe("who reads a change of a costly place", () => {
  const readersOf = async (routeKind: "feature" | "fix" | "docs", workType: "content-post" | "marketing-ads" | "research-docs", file: string, zones = [file]) => {
    const env = driverWithAgents({ getSettings: () => ({ slopFreeZones: zones }) });
    try {
      expect(await env.start({ routeKind, workType, goal: "Change the prices.", waveTasks: [{ nodeId: "a", title: "A", prompt: "Do it.", waveIndex: 0, ownsPaths: [file], dependsOn: [], isPilot: true }] })).toMatchObject({ ok: true });
      return { kinds: effectiveReviewCriticKinds(env.pipeline()), security: readsForSecurity(env.pipeline()) };
    } finally {
      env.close();
    }
  };
  it.each(["feature", "fix", "docs"] as const)("program files and pages are read for attacks too, also when the work was asked for as a text: %s", async (routeKind) => {
    for (const workType of ["content-post", "marketing-ads", "research-docs"] as const) for (const file of ["site/prices.html", "site/prices.ts"]) {
      expect([workType, file, (await readersOf(routeKind, workType, file)).security]).toEqual([workType, file, true]);
    }
  });
  describe("that only the goal of a marketing text names", () => {
    const PAGE = "src/prices.html";
    const start = async (goal: string, more: object = {}) => {
      const env = driverWithAgents({ getSettings: () => ({ slopFreeZones: ["apps/bot/" + PAGE, PAGE] }) });
      const answer = await env.start({ routeKind: "docs", workType: "marketing-ads", goal, ...more });
      const run = env.repo.getPipelineByRunId("run-invented");
      env.close();
      return { answer, route: run === null ? null : [run.routeKind, run.workType, readsForSecurity(run)] };
    };
    const card = (places: object) => ({ cards: [{ id: "K1", result: "New text", doneWhen: [{ text: "It is there" }], ...places }] });

    it("is asked about before anything starts: it may be changed or only read", async () => {
      for (const routeKind of ["docs", "feature", "fix"]) {
        const { answer, route } = await start("New text about the price, " + PAGE, { routeKind });
        expect([answer.ok, answer.reasonCode, route]).toEqual([false, "costly_place_unclear", null]);
        expect(answer.message).toContain("A mistake in " + PAGE + " is costly here");
        expect(answer.message).toContain("routeKind fix or feature with workType frontend-design or backend");
      }
    });
    it.each([
      ["changed, as a card says", "New text about the price in " + PAGE, card({ files: [PAGE] }), ["feature", "frontend-design", true]],
      ["changed, asked for as what it is", "New text about the price in " + PAGE, { routeKind: "fix", workType: "frontend-design" }, ["fix", "frontend-design", true]],
      ["read, as a card says", "Ads in the tone of " + PAGE, card({ newFiles: ["ads/may.md"], readFirst: [PAGE] }), ["docs", "marketing-ads", false]],
      ["a page nobody has marked", "Ads in the tone of src/about.html", {}, ["docs", "marketing-ads", false]],
      ["a post, which ends in a text and writes into no file", "A post about " + PAGE, { workType: "content-post" }, ["docs", "content-post", false]],
      ["a description of the code", "Describe how " + PAGE + " is built", { workType: "research-docs" }, ["docs", "research-docs", false]],
    ])("%s", async (_case, goal, more, expected) => {
      expect(await start(goal, more)).toMatchObject({ answer: { ok: true }, route: expected });
    });
  });

  it("a writer keeps a page nobody has marked, and a text has readers for texts", async () => {
    expect((await readersOf("docs", "content-post", "site/about.html", ["site/prices.html"])).kinds).toEqual(["spec-critic"]);
    expect((await readersOf("docs", "content-post", "terms/refunds.md")).kinds).toEqual(["spec-critic"]);
  });
});

it("the machine of the project answers through its client, also for a folder without git", async () => {
  const plain = realpathSync(mkdtempSync(join(tmpdir(), "go-")));
  const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir: plain });
  try {
    mkdirSync(join(plain, "money"));
    writeFileSync(join(plain, "money", "a.lua"), "");
    const caller = createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true });
    expect(await caller.inspectCarefulPaths({ workspacePath: plain, paths: ["money", "none"] }, { hostId: "local", timeoutMs: 30_000 }))
      .toEqual([{ path: "money", fileCount: 1, files: ["money/a.lua"] }, { path: "none", fileCount: 0, files: [] }]);
  } finally {
    await host.harness.lifecycle.dispose();
    await rm(plain, { recursive: true, force: true, maxRetries: 5 });
  }
});
