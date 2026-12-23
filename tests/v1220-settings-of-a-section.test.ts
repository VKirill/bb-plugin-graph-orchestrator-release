import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectSettingsOutput } from "@/src/contracts/pm-schemas";
import type { SectionOrProject } from "@/src/contracts/section-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createSettingsKvRepo, createSettingsService } from "@/src/modules/pm-room/server";
import { comparableFolder } from "@/src/shared/sections";
import { sectionPlaceOf } from "@/src/shared/repository-around";
import { driverWithAgents } from "./fixtures/driver";
import { sectionAt, wholeProject } from "./fixtures/sections";
import { repositoryWith } from "./support/projects";
import { copyReady } from "./support/ready-copy";
import { wholePlugin } from "./support/whole-plugin";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function temp(): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "go-")));
  cleanups.push(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }));
  return folder;
}
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();

describe("settings of a section", () => {
  const [cakes, tents] = [sectionAt("/work/cakes"), sectionAt("/work/tents")];
  function hub(kept: Record<string, unknown> = {}) {
    const kv = new Map<string, unknown>(Object.entries(kept));
    const publishRealtime = vi.fn();
    const coreBridgeService = {
      kvGet: async (key: string) => structuredClone(kv.get(key)), kvSet: async (key: string, value: unknown) => { kv.set(key, structuredClone(value)); },
      kvListKeys: async (prefix: string) => [...kv.keys()].filter((key) => key.startsWith(prefix)), publishRealtime,
    } as unknown as CoreBridgeService;
    return { kv, publishRealtime, settings: createSettingsService({ settingsKvRepo: createSettingsKvRepo({ coreBridgeService }), coreBridgeService }) };
  }

  it("hold only there and only while they are switched on; everything it left alone follows the common ones", async () => {
    const { settings, publishRealtime } = hub();
    const coder = { providerId: "codex", model: "m", reasoningLevel: "high" };
    await settings.updateProjectSettings({ section: cakes, isOwn: true, changes: { gitDelivery: { deliveryTarget: "commit-only" }, roleModels: { "code-worker": coder } } });
    await settings.updateProjectSettings({ section: cakes, changes: { gitDelivery: { baseBranch: "develop" } } });
    await settings.updateSettings({ maxParallelWorkers: 7, gitDelivery: { branchPrefix: "go/" } });
    const own = await settings.getSettings(cakes);
    expect(own).toMatchObject({ maxParallelWorkers: 7, gitDelivery: { deliveryTarget: "commit-only", baseBranch: "develop", branchPrefix: "go/" } });
    expect(own.roleModels["code-worker"]).toEqual(coder);
    expect(own.roleModels["fixer"]).toBeNull();
    // Another repository of the same project, the same folder on another machine, and the project without a folder.
    for (const other of [tents, sectionAt("/work/cakes", "P", "laptop"), wholeProject()]) {
      expect((await settings.getSettings(other)).gitDelivery).toMatchObject({ deliveryTarget: "open-pr", baseBranch: "main" });
    }
    // The folder keeps them, whichever project of BB it is opened from.
    expect((await settings.getSettings(sectionAt("/work/cakes/", "Q"))).gitDelivery).toMatchObject({ deliveryTarget: "commit-only" });
    expect(publishRealtime).toHaveBeenCalledWith("graph-orchestrator", expect.objectContaining({ type: "settings.updated", projectId: "P" }));

    const off = await settings.updateProjectSettings({ section: cakes, isOwn: false });
    expect(off.settings.gitDelivery?.deliveryTarget).toBe("open-pr");
    expect((await settings.updateProjectSettings({ section: cakes, isOwn: true })).settings.gitDelivery?.deliveryTarget).toBe("commit-only");
    expect(await settings.updateProjectSettings({ section: cakes, reset: true })).toMatchObject({ isOwn: true, changes: {} });
  });

  it("keep a change that was meant for what holds there from reaching every project", async () => {
    const { settings } = hub();
    expect(await settings.updateSettingsShownIn(cakes, { maxParallelWorkers: 5 })).toMatchObject({ maxParallelWorkers: 5 });
    await settings.updateProjectSettings({ section: cakes, isOwn: true });
    expect(await settings.updateSettingsShownIn(cakes, { maxParallelWorkers: 9 })).toBeNull();
    // A switch that is on its way already counts too.
    const switching = settings.updateProjectSettings({ section: tents, isOwn: true });
    expect(await settings.updateSettingsShownIn(tents, { maxParallelWorkers: 9 })).toBeNull();
    await switching;
    expect((await settings.getSettings(wholeProject())).maxParallelWorkers).toBe(5);
  });

  it("do not take what belongs to the owner or the machine, and one unreadable value costs only itself", async () => {
    const { settings, kv } = hub();
    await expect(settings.updateProjectSettings({ section: cakes, changes: { nightlyDistillerEnabled: false } as never })).rejects.toThrow();
    await settings.updateProjectSettings({ section: cakes, isOwn: true });
    const [key] = [...kv.keys()];
    kv.set(key!, { isOwn: true, changes: { maxParallelWorkers: "many", docsLanguage: "ru", fromTomorrow: 1 }, carefulPaths: ["src/pay", 7, ""] });
    expect(await settings.getProjectSettings(cakes)).toEqual({ isOwn: true, changes: { docsLanguage: "ru" }, carefulPaths: ["src/pay"], isOfWholeProject: false });
  });

  it("say how the agent of a chat there talks, also after a restart, and whether only the machine can tell", async () => {
    const english = { isOwn: true, changes: { chatLanguage: "en" as const } };
    const { settings, kv } = hub({ "settings:project:v1:Q": english });
    const said = (service: typeof settings, projectId: string, hostId: string | null, folder: string | null) => {
      const { languages, isCertain } = service.languagesOfChat({ projectId, hostId, folder });
      return [languages.chatLanguage, isCertain];
    };
    await vi.waitFor(() => expect(said(settings, "P", "host", "/work/cakes")).toEqual(["ru", true]));
    await settings.updateProjectSettings({ section: cakes, ...english });
    await settings.updateProjectSettings({ section: tents, changes: english.changes });
    const { settings: restarted } = hub(Object.fromEntries(kv));
    await vi.waitFor(() => expect(said(restarted, "P", "host", "/work/cakes/")).toEqual(["en", true]));
    for (const service of [settings, restarted]) {
      expect(said(service, "P", "host", "/work/tents")).toEqual(["ru", true]);
      // It may be a working copy of the cakes or a link to them.
      expect(said(service, "P", "host", "/copies/tree")).toEqual(["ru", false]);
      expect(said(service, "P", null, "/work/cakes")).toEqual(["ru", false]);
      // Nothing on the laptop has a language of its own, and a chat without a folder follows no section.
      expect(said(service, "P", "laptop", "/work/cakes")).toEqual(["ru", true]);
      expect(said(service, "P", null, null)).toEqual(["ru", true]);
      expect(said(service, "Q", "laptop", "/work/shop")).toEqual(["en", true]);
      expect((await service.getSettings(sectionAt("/work/shop", "Q", "laptop"))).chatLanguage).toBe("en");
    }
    await settings.updateProjectSettings({ section: sectionAt("/work/cakes", "P", "laptop"), isOwn: true });
    expect(said(settings, "P", "host", "/work/cakes")).toEqual(["en", true]);
  });

  describe("that were made for the whole project before v1.22.0", () => {
    const OLD = "settings:project:v1:P";
    const made = { isOwn: true, changes: { maxParallelWorkers: 5, gitDelivery: { deliveryTarget: "push-branch" } } };

    it("hold in every section of that project until one gets its own, and nothing of them is lost by that", async () => {
      const { settings, kv } = hub({ [OLD]: made });
      for (const place of [cakes, tents, wholeProject()]) {
        expect(await settings.getProjectSettings(place)).toEqual({ ...made, carefulPaths: [], isOfWholeProject: true });
        expect(await settings.getSettings(place)).toMatchObject({ maxParallelWorkers: 5, gitDelivery: { deliveryTarget: "push-branch" } });
      }
      expect((await settings.getSettings(sectionAt("/work/cakes", "Q"))).maxParallelWorkers).toBe(3);

      const changed = await settings.updateProjectSettings({ section: cakes, changes: { gitDelivery: { baseBranch: "develop" } } });
      expect(changed).toMatchObject({
        isOwn: true, isOfWholeProject: false, section: cakes,
        changes: { maxParallelWorkers: 5, gitDelivery: { deliveryTarget: "push-branch", baseBranch: "develop" } },
      });
      expect(await settings.getProjectSettings(tents)).toEqual({ ...made, carefulPaths: [], isOfWholeProject: true });
      expect(kv.get(OLD)).toEqual(made);
    });

    it("do not come back after a section has given them up", async () => {
      const { settings } = hub({ [OLD]: made });
      await settings.updateProjectSettings({ section: cakes, reset: true });
      expect(await settings.getProjectSettings(cakes)).toEqual({ isOwn: true, changes: {}, carefulPaths: [], isOfWholeProject: false });
      await settings.updateProjectSettings({ section: tents, isOwn: false });
      expect((await settings.getSettings(tents)).maxParallelWorkers).toBe(3);
    });
  });
});

describe("which folder is the section", () => {
  it.each([
    ["/work/cakes/", "/work/cakes"], ["C:\\Work\\Cakes\\", "c:/work/cakes"], ["c:/work/cakes", "c:/work/cakes"], ["/Work/Cakes", "/Work/Cakes"],
    ["\\\\Server\\Share\\Cakes", "//server/share/cakes"],
    // Outside of Windows these are three folders beside "/work/cakes".
    ["/work\\cakes", "/work\\cakes"], ["/work/cakes ", "/work/cakes "], ["/work/ cakes", "/work/ cakes"],
  ])("%s is spelled %s", (folder, spelled) => {
    expect(comparableFolder(folder)).toBe(spelled);
  });

  it("a further worktree belongs to the main checkout, also for a folder inside it", () => {
    const [main, copies] = [temp(), temp()];
    copyReady(main, repositoryWith, { "apps/bot/a.txt": "one\n" });
    const tree = join(copies, "tree");
    git(main, "worktree", "add", "-q", tree);
    expect(sectionPlaceOf(main)).toEqual({ folder: main, top: null });
    expect(sectionPlaceOf(join(main, "apps", "bot"))).toEqual({ folder: join(main, "apps", "bot"), top: main });
    expect(sectionPlaceOf(tree)).toEqual({ folder: main, top: null });
    expect(sectionPlaceOf(join(tree, "apps", "bot"))).toEqual({ folder: join(main, "apps", "bot"), top: main });
    // A repository of its own inside another one stays its own.
    git(main, "clone", "-q", main, join(main, "vendored"));
    expect(sectionPlaceOf(join(main, "vendored"))).toEqual({ folder: join(main, "vendored"), top: null });
    const shelf = temp();
    expect(sectionPlaceOf(shelf)).toEqual({ folder: shelf, top: null });
    expect(sectionPlaceOf(join(shelf, "gone"))).toBeNull();
  });

  it("a worktree of a bare repository is its own section: there is no main checkout", () => {
    const [main, folder] = [temp(), temp()];
    copyReady(main, repositoryWith, { "a.txt": "one\n" });
    git(folder, "clone", "-q", "--bare", main, "store.git");
    git(join(folder, "store.git"), "worktree", "add", "-q", join(folder, "tree"), "main");
    expect(sectionPlaceOf(join(folder, "tree"))).toEqual({ folder: join(folder, "tree"), top: null });
  });
});

describe("the screens and the runs", () => {
  it("a chat in a worktree reads and changes the settings of its section, and a neighbour keeps the common ones", async () => {
    const [main, copies, other] = [temp(), temp(), temp()];
    copyReady(main, repositoryWith, { "a.txt": "one\n" });
    const tree = join(copies, "tree");
    git(main, "worktree", "add", "-q", tree);
    const plugin = wholePlugin({ main: { projectId: "P", folder: main }, tree: { projectId: "P", folder: tree }, other: { projectId: "P", folder: other } });
    cleanups.push(plugin.close);
    const look = (threadId: string) => plugin.rpc<ProjectSettingsOutput>("projectSettingsGet", { projectId: "P", threadId });

    const { section } = await look("tree");
    expect(section).toEqual({ projectId: "P", hostId: "host", folder: main, top: null });
    await plugin.rpc("projectSettingsUpdate", { section, isOwn: true, changes: { maxParallelWorkers: 9 } });
    expect(await look("main")).toMatchObject({ isOwn: true, isOfWholeProject: false, settings: { maxParallelWorkers: 9 } });
    expect(await look("other")).toMatchObject({ isOwn: false, settings: { maxParallelWorkers: 3 }, section: { folder: other } });

    // Whose settings these are cannot be said without the machine, so nothing is shown for them.
    plugin.state.isAway = true;
    await expect(look("tree")).rejects.toThrow();
  });

  it("a chat talks as its section has it, wherever it is opened: the plugin says so, or says who knows", async () => {
    const [main, copies, other] = [temp(), temp(), temp()];
    copyReady(main, repositoryWith, { "a.txt": "one\n" });
    git(main, "worktree", "add", "-q", join(copies, "tree"));
    symlinkSync(main, join(copies, "link"), "junction");
    const chat = (folder: string) => ({ projectId: "P", folder });
    const plugin = wholePlugin({ main: chat(main), tree: chat(join(copies, "tree")), link: chat(join(copies, "link")), other: chat(other) });
    cleanups.push(plugin.close);
    const asks = "Call graph_orchestrator_pm_passport before your first reply";
    const seen = async (threadId: string) => {
      const text = await plugin.instructionsOf(threadId);
      const { languages } = await plugin.tool("graph_orchestrator_pm_passport", { projectId: "P" }, threadId) as { languages: { chatLanguage: string } };
      return { inEnglish: text.includes("in plain English"), asks: text.includes(asks), passport: languages.chatLanguage };
    };
    // While nobody has a language of its own there is nothing to ask, once the hub has read what it keeps.
    await vi.waitFor(async () => expect(await seen("tree")).toEqual({ inEnglish: false, asks: false, passport: "ru" }));

    const { section } = await plugin.rpc<ProjectSettingsOutput>("projectSettingsGet", { projectId: "P", threadId: "main" });
    await plugin.rpc("projectSettingsUpdate", { section, isOwn: true, changes: { chatLanguage: "en" } });
    expect(await seen("main")).toEqual({ inEnglish: true, asks: false, passport: "en" });
    for (const copy of ["tree", "link"]) expect(await seen(copy)).toEqual({ inEnglish: false, asks: true, passport: "en" });
    expect(await seen("other")).toEqual({ inEnglish: false, asks: true, passport: "ru" });
    expect(await plugin.instructionsOf("main", "laptop")).not.toContain("in plain English");
  });

  it("a project without a folder can be read and not changed", async () => {
    const plugin = wholePlugin();
    cleanups.push(plugin.close);
    expect(await plugin.rpc("projectSettingsGet", { projectId: "P" })).toMatchObject({ isOwn: false, section: null });
    await expect(plugin.rpc("projectSettingsUpdate", { section: null, isOwn: true })).rejects.toThrow();
  });

  it("a run follows the section of the folder it was started in, from its models to its delivery", async () => {
    const asked = { settings: [] as SectionOrProject[], copy: [] as SectionOrProject[], agents: [] as SectionOrProject[] };
    const env = driverWithAgents({
      locateSections: async (_hostId, folders) => folders.map((folder) => ({ folder: folder.replace("/copies/tree", "/work/cakes"), top: "/work" })),
      getSettings: (section) => { asked.settings.push(section); return { slopFreeZones: [] }; },
      prepareRunWorkspace: async ({ section, sourcePath }) => {
        asked.copy.push(section);
        return { kind: "ready", own: { environmentId: "env", workspacePath: "/runs/one", hostId: "host" }, runWorkspace: { mode: "own", sourcePath } as never };
      },
      executionPoolService: { spawnRoleThread: async ({ section }: { section: SectionOrProject }) => {
        asked.agents.push(section);
        return { ok: true, role: "code-worker", threadId: "thr-1", reused: false, policyEnforcement: "stock-advisory", via: "stock-sqlite-key" };
      } } as never,
    });
    cleanups.push(env.close);
    expect(await env.start({ workspaceRoot: "/copies/tree" })).toMatchObject({ ok: true });
    const cakes = { projectId: "proj", hostId: "host", folder: "/work/cakes", top: "/work" };
    expect(env.pipeline()).toMatchObject({ workspaceRoot: "/runs/one", section: { folder: "/work/cakes", top: "/work" } });
    for (const places of Object.values(asked)) {
      expect(places.length).toBeGreaterThan(0);
      for (const place of places) expect(place).toEqual(cakes);
    }
  });

  it("does not start while the machine cannot say whose settings hold", async () => {
    const prepareRunWorkspace = vi.fn();
    const env = driverWithAgents({ locateSections: () => Promise.reject(new Error("host is offline")), prepareRunWorkspace });
    cleanups.push(env.close);
    const answer = await env.start();
    expect(answer).toMatchObject({ ok: false, reasonCode: "machine_unavailable", pipeline: null });
    expect(answer.message).toContain("/work/project did not answer: host is offline. Nothing was started");
    expect(prepareRunWorkspace).not.toHaveBeenCalled();
  });
});
