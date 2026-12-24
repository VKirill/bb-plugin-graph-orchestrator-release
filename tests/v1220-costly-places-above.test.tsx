// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HandoffStartPipelineOutput } from "@/src/contracts/handoff-schemas";
import type { PmGetProjectPassportOutput, PmOnboardProjectOutput, ProjectSettingsChanges, ProjectSettingsOutput } from "@/src/contracts/pm-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { riskTierOfRun, sectionOfRun } from "@/src/modules/execution-pool";
import { analyzeBrownfieldGrounding, DEFAULT_SLOP_FREE_ZONES, setupProgressOf } from "@/src/modules/pm-room";
import { createSettingsKvRepo, createSettingsService } from "@/src/modules/pm-room/server";
import { PmWorldModelTab } from "@/src/modules/pm-room/ui";
import { matchesRiskZone, zonesSeenFrom } from "@/src/shared/risk-zones";
import { bb, passport, resetBb } from "./fixtures/app-sdk";
import { driverWithAgents } from "./fixtures/driver";
import { sectionAt } from "./fixtures/sections";
import { repositoryWith } from "./support/projects";
import { copyReady } from "./support/ready-copy";
import { wholePlugin } from "./support/whole-plugin";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

const cleanups: (() => unknown)[] = [];
afterEach(async () => { cleanup(); for (const undo of cleanups.splice(0).reverse()) await undo(); });
function temp(): string {
  const folder = realpathSync.native(mkdtempSync(path.join(tmpdir(), "go-")));
  cleanups.push(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }));
  return folder;
}

describe("a costly place of the top, seen from a folder inside it", () => {
  it.each([
    ["leads into the folder", "apps/bot/src/ledger/**", ["src/ledger/**"]],
    ["is one file of it, whatever the case", "Apps/Bot/src/Prices.test.ts", ["src/Prices.test.ts"]],
    ["leads there through a pattern", "apps/*/src/ledger", ["src/ledger"]],
    ["ends at any depth", "apps/**/ledger/**", ["**/ledger/**"]],
    ["may begin on the way and in the folder", "apps/**/bot/src/**", ["**/bot/src/**", "src/**"]],
    ["is the folder itself", "apps/bot/**", ["./**"]],
    ["holds the whole folder", "apps/**", ["./**"]],
    ["holds everything in it", "apps/bot/*", ["./**"]],
    ["lies elsewhere", "apps/web/**", []],
    ["means every depth already", "**/ledger/**", []],
    ["says no place", "**", []],
  ])("%s: %s", (_case, zone, rests) => {
    expect(zonesSeenFrom("apps/bot", [zone])).toEqual([zone, ...rests]);
  });

  it("covers from there at least every file it covers at the top", () => {
    const paths = (names: string[], most: number): string[] =>
      most === 0 ? [] : [...names, ...paths(names, most - 1).flatMap((rest) => names.map((name) => name + "/" + rest))];
    const files = [...new Set(paths(["a", "b", "c"], 2))];
    const lost: string[] = [];
    for (const zone of new Set(paths(["a", "b", "*", "**"], 4))) for (const way of new Set(paths(["a", "b"], 2))) {
      const seen = zonesSeenFrom(way, [zone]);
      for (const file of files) if (matchesRiskZone(way + "/" + file, zone) && !seen.some((own) => matchesRiskZone(file, own))) lost.push(way + " + " + file + " in " + zone);
    }
    expect(lost).toEqual([]);
  });
});

describe("the settings of a folder inside a repository", () => {
  const [shop, bot] = [sectionAt("/shop"), sectionAt("/shop/apps/bot", "P", "host", "/shop")];
  function hub() {
    const kv = new Map<string, unknown>();
    const coreBridgeService = {
      kvGet: async (key: string) => kv.get(key), kvSet: async (key: string, value: unknown) => { kv.set(key, value); }, publishRealtime: () => undefined,
    } as unknown as CoreBridgeService;
    return createSettingsService({ settingsKvRepo: createSettingsKvRepo({ coreBridgeService }), coreBridgeService });
  }
  const COMMON = [...DEFAULT_SLOP_FREE_ZONES];

  it("have the costly places of the top beside their own, and nothing else from there", async () => {
    const settings = hub();
    await settings.updateProjectSettings({
      section: shop, isOwn: true, changes: { slopFreeZones: ["migrations/**", "apps/bot/src/ledger/**"], maxParallelWorkers: 7, gitDelivery: { deliveryTarget: "commit-only" } },
    });
    // The top left most of the common places out. That is its own matter.
    expect((await settings.getSettings(shop)).slopFreeZones).toEqual(["migrations/**", "apps/bot/src/ledger/**"]);
    expect(await settings.getSettings(bot)).toMatchObject({
      slopFreeZones: [...COMMON, "apps/bot/src/ledger/**", "src/ledger/**"], maxParallelWorkers: 3, gitDelivery: { deliveryTarget: "open-pr" },
    });
    const own = await settings.updateProjectSettings({ section: bot, isOwn: true, changes: { slopFreeZones: ["src/own/**"] } });
    expect(own.settings.slopFreeZones).toEqual(["src/own/**", "apps/bot/src/ledger/**", "src/ledger/**"]);
    // What came from above is not taken over: it goes when the top gives it up.
    expect(own.changes).toEqual({ slopFreeZones: ["src/own/**"] });
    await settings.updateProjectSettings({ section: shop, isOwn: false });
    expect((await settings.getSettings(bot)).slopFreeZones).toEqual(["src/own/**"]);
    // A place the setup marked at the top holds whatever the switch says there.
    await settings.updateProjectSettings({ section: shop, carefulPaths: ["apps/bot/src/tax.ts"] });
    expect((await settings.getSettings(bot)).slopFreeZones).toEqual(["src/own/**", "apps/bot/src/tax.ts", "src/tax.ts"]);
  });

  it("are those a run starts with, and its record leads back to them", async () => {
    const settings = hub();
    await settings.updateProjectSettings({ section: sectionAt("/shop", "proj"), isOwn: true, changes: { slopFreeZones: ["apps/bot/src/ledger/**", "apps/web/**"] } });
    const started = async (goal: string) => {
      const env = driverWithAgents({
        locateSections: async (_hostId, folders) => folders.map((folder) => ({ folder, top: "/shop" })), getSettings: (section) => settings.getSettings(section),
      });
      cleanups.push(env.close);
      expect(await env.start({ workspaceRoot: "/shop/apps/bot", goal })).toMatchObject({ ok: true });
      return env.pipeline();
    };
    const run = await started("Repair the sum in src/ledger/sum.ts.");
    expect(run).toMatchObject({ riskTier: "high", section: { folder: "/shop/apps/bot", top: "/shop" } });
    expect(run.routePlan!.reviewers).toEqual(["code-critic"]);
    expect((await settings.getSettings(sectionOfRun(run))).slopFreeZones).toEqual(run.routePlan!.riskZones);

    const harmless = await started("Repair the title in src/pages/home.ts.");
    expect(harmless.riskTier).toBe("low");
    // The measured change names its files from the top of the repository.
    const changed = (file: string) => riskTierOfRun({
      riskTier: harmless.riskTier, routePlan: harmless.routePlan,
      reviewChange: { patchPath: "p", baseCommit: "a".repeat(40), tree: "b".repeat(40), round: "r0", fileCount: 1, added: 1, deleted: 0, files: [{ path: file, added: 1, deleted: 0 }] },
    }) === "high";
    expect(["apps/bot/src/pages/home.ts", "apps/bot/src/ledger/sum.ts", "apps/web/a.ts"].map(changed)).toEqual([false, true, true]);
  });

  it("warn the talk about a request as well", () => {
    const seen = (zones: string[], file: string) => analyzeBrownfieldGrounding({
      candidateTitle: "x", candidateKeywords: [], candidatePaths: [file], worldModel: { productMapMarkdown: "", slopFreeZonePatterns: [] } as never, activeDagNodes: [],
      slopFreeZones: zonesSeenFrom("apps/bot", zones),
    }).slopFreeHits;
    expect(seen(["apps/bot/src/ledger/**"], "src/ledger/sum.ts")).toEqual(["src/ledger/sum.ts"]);
    expect(seen(["apps/**"], "src/pages/home.ts")).toEqual(["src/pages/home.ts"]);
    expect(seen(["apps/web/**"], "src/pages/home.ts")).toEqual([]);
  });
});

describe("costly places marked by the setup at the top of a repository", () => {
  const CODE = {
    ".gitignore": ".orchestrator/\n.ai-factory/\n", "apps/bot/src/ledger/sum.ts": "export const a = 1;\n", "apps/bot/src/home.ts": "export const h = 1;\n", "apps/web/src/w.ts": "export const w = 1;\n",
  };
  // A code project is not set up without a check that can run.
  const CHECKS = { checks: [{ name: "node", folder: ".", command: [process.execPath, "-e", "0"] }] };
  async function shopWith(paths: string[]) {
    const [root, trees] = [temp(), temp()];
    copyReady(root, repositoryWith, CODE);
    const tree = path.join(trees, "tree");
    execFileSync("git", ["worktree", "add", "-q", tree], { cwd: root, stdio: "pipe" });
    const [bot, web] = [path.join(root, "apps", "bot"), path.join(root, "apps", "web")];
    const plugin = wholePlugin({
      top: { projectId: "P", folder: root }, bot: { projectId: "P", folder: bot }, web: { projectId: "P", folder: web }, tree: { projectId: "P", folder: path.join(tree, "apps", "bot") },
    });
    cleanups.push(plugin.close);
    const setUp = (chat: string, more: object) =>
      plugin.tool("graph_orchestrator_pm_onboard", { projectId: "P", primaryGoal: "Sell courses.", checks: CHECKS, ...more }, chat) as unknown as Promise<PmOnboardProjectOutput>;
    await setUp("top", { carefulPlaces: [{ words: "Счета", paths }] });
    return { root, plugin, setUp, passport: (chat: string) => plugin.rpc<PmGetProjectPassportOutput>("pmGetProjectPassport", { projectId: "P", threadId: chat }) };
  }

  it("stand in the passport of the folder that has them, with the folder they come from", async () => {
    const { root, plugin, setUp, passport: of } = await shopWith(["apps/bot/src/ledger/**", "apps/web/src/w.ts"]);
    expect(await of("top")).toMatchObject({ carefulPaths: ["apps/bot/src/ledger/**", "apps/web/src/w.ts"], carefulAbove: null });
    for (const chat of ["bot", "tree"]) expect(await of(chat)).toMatchObject({ carefulPaths: [], carefulAbove: { folder: root, paths: ["src/ledger/**"] } });
    expect(await of("web")).toMatchObject({ carefulAbove: { folder: root, paths: ["src/w.ts"] } });
    expect(setupProgressOf(await of("bot")).steps.find(({ id }) => id === "careful")!.state).toBe("done");

    const { section, settings } = await plugin.rpc<ProjectSettingsOutput>("projectSettingsGet", { projectId: "P", threadId: "bot" });
    expect(settings.slopFreeZones).toContain("src/ledger/**");
    // One that the folder marks itself is its own, and the answer of a setup says the same as the passport.
    const changes: ProjectSettingsChanges = { slopFreeZones: ["src/home.ts"], gitDelivery: { worktreeIsolation: "shared-checkout" } };
    await plugin.rpc("projectSettingsUpdate", { section, isOwn: true, changes });
    const expected = { carefulPaths: ["src/home.ts"], carefulAbove: { folder: root, paths: ["src/ledger/**"] } };
    expect(await of("bot")).toMatchObject(expected);
    expect((await setUp("bot", { preview: true })).passport).toMatchObject(expected);

    await plugin.rpc("projectSettingsUpdate", { section, changes: { slopFreeZones: ["src/ledger/**"] } });
    expect(await of("bot")).toMatchObject({ carefulPaths: ["src/ledger/**"], carefulAbove: null });
    await plugin.rpc("projectSettingsUpdate", { section, changes });

    const run = await plugin.rpc<HandoffStartPipelineOutput>("handoffStartPipeline", {
      runId: "run", projectId: "P", routeKind: "fix", workType: "backend", title: "Repair", goal: "Repair the sum in src/ledger/sum.ts.", parentThreadId: "bot",
    });
    expect(run).toMatchObject({ ok: true, pipeline: { riskTier: "high" } });
  });

  it("get there by the way the refusal names, when the folder has no notes of its own", async () => {
    const { root, plugin, setUp, passport: of } = await shopWith(["apps/web/src/w.ts"]);
    const mark = (chat: string, path: string) => setUp(chat, { carefulPlaces: [{ words: "Счета", paths: [path] }] });
    await expect(mark("bot", "src/ledger/**")).rejects.toThrow("Work on those notes with that folder as workspaceRoot, and name the paths of carefulPlaces from there: they count in this folder too.");
    expect(await of("bot")).toMatchObject({ inheritedFrom: root, carefulPaths: [], carefulAbove: null });

    expect((await mark("top", "apps/bot/src/ledger/**")).notApplied.join()).not.toContain("carefulPlaces");
    expect(await of("bot")).toMatchObject({ carefulAbove: { folder: root, paths: ["src/ledger/**"] } });
    expect(setupProgressOf(await of("bot")).steps.find(({ id }) => id === "careful")!.state).toBe("done");
    // A copy of its own needs a chat of BB, which nobody has here.
    await plugin.rpc("settingsUpdate", { gitDelivery: { worktreeIsolation: "shared-checkout" } });
    const run = await plugin.rpc<HandoffStartPipelineOutput>("handoffStartPipeline", {
      runId: "run", projectId: "P", routeKind: "fix", workType: "backend", title: "Repair", goal: "Repair the sum in src/ledger/sum.ts.", parentThreadId: "bot",
    });
    expect(run).toMatchObject({ ok: true, pipeline: { riskTier: "high" } });
  });

  it("may be the whole folder; a place without files there is not named", async () => {
    const { root, plugin, passport: of } = await shopWith(["apps/bot/**"]);
    expect(await of("bot")).toMatchObject({ carefulAbove: { folder: root, paths: ["./**"] } });
    expect(await of("web")).toMatchObject({ carefulAbove: null });
    // The owner may write a path in the settings in a way no setup would.
    const { section } = await plugin.rpc<ProjectSettingsOutput>("projectSettingsGet", { projectId: "P", threadId: "top" });
    await plugin.rpc("projectSettingsUpdate", { section, isOwn: true, changes: { slopFreeZones: ["/apps/web/src/w.ts", "~/x", "../y"] } });
    expect(await of("web")).toMatchObject({ carefulAbove: { folder: root, paths: ["src/w.ts"] } });
  });
});

describe("the page of the project", () => {
  beforeEach(() => { resetBb(); bb.page = { projectId: "P", threadId: null }; bb.projects = [{ id: "P", name: "Shop" }]; });
  it.each([
    [["src/ledger/**", "**/tax/**"], "Здесь правки проверяют строже: src/ledger, tax. Так отмечено для всей программы, в папке /shop."],
    [["./**"], "Вся эта папка: любую правку в ней проверяют строже. Так отмечено для всей программы, в папке /shop."],
  ])("says which costly places come from the whole program: %o", async (paths, words) => {
    bb.answers["pmGetProjectPassport"] = passport("P", { carefulAbove: { folder: "/shop", paths } });
    render(<PmWorldModelTab />);
    expect((await screen.findByText("Дорогие места")).nextElementSibling!.textContent).toBe(words);
  });
  it("says nothing about them where there are none", async () => {
    bb.answers["pmGetProjectPassport"] = passport("P");
    render(<PmWorldModelTab />);
    await screen.findByText("Как разложен код");
    expect(screen.queryByText("Дорогие места")).toBeNull();
  });
});
