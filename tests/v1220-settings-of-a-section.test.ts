import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectSettingsOutput } from "@/src/contracts/pm-schemas";
import type { SectionOrProject } from "@/src/contracts/section-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createSettingsKvRepo, createSettingsService, DEFAULT_ORCHESTRATOR_SETTINGS } from "@/src/modules/pm-room/server";
import { sectionPlaceOf } from "@/src/shared/repository-around";
import { comparableFolder, sectionFrom } from "@/src/shared/sections";
import { driverWithAgents } from "./fixtures/driver";
import { sectionAt, wholeProject } from "./fixtures/sections";
import { repositoryWith } from "./support/projects";
import { copyReady } from "./support/ready-copy";
import { wholePlugin } from "./support/whole-plugin";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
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
      kvGet: async (key: string) => structuredClone(kv.get(key)),
      kvSet: async (key: string, value: unknown) => { kv.set(key, structuredClone(value)); },
      kvListKeys: async (prefix: string) => [...kv.keys()].filter((key) => key.startsWith(prefix)),
      publishRealtime,
    } as unknown as CoreBridgeService;
    return {
      kv,
      publishRealtime,
      settings: createSettingsService({ settingsKvRepo: createSettingsKvRepo({ coreBridgeService }), coreBridgeService }),
    };
  }

  it("hold only there and only while they are switched on; everything it left alone follows the common ones", async () => {
    const { settings, publishRealtime } = hub();
    const coder = { providerId: "codex", model: "m", reasoningLevel: "high" };
    await settings.updateProjectSettings({ section: cakes, isOwn: true, changes: { gitDelivery: { deliveryTarget: "commit-only" }, roleModels: { coder } } });
    await settings.updateProjectSettings({ section: cakes, changes: { gitDelivery: { baseBranch: "develop" } } });
    await settings.updateSettings({ buildFixAttempts: 4, gitDelivery: { branchPrefix: "go/" } });
    const own = await settings.getSettings(cakes);
    expect(own).toMatchObject({ buildFixAttempts: 4, gitDelivery: { deliveryTarget: "commit-only", baseBranch: "develop", branchPrefix: "go/" } });
    expect(own.roleModels.coder).toEqual(coder);
    expect(own.roleModels.critic).toBeNull();
    for (const other of [tents, sectionAt("/work/cakes", "P", "laptop"), wholeProject()]) {
      expect((await settings.getSettings(other)).gitDelivery).toMatchObject({ deliveryTarget: "open-pr", baseBranch: "main" });
    }
    expect((await settings.getSettings(sectionAt("/work/cakes/", "Q"))).gitDelivery).toMatchObject({ deliveryTarget: "commit-only" });
    expect(publishRealtime).toHaveBeenCalledWith("graph-orchestrator", expect.objectContaining({ type: "settings.updated", projectId: "P" }));

    const off = await settings.updateProjectSettings({ section: cakes, isOwn: false });
    expect(off.settings.gitDelivery?.deliveryTarget).toBe("open-pr");
    expect((await settings.updateProjectSettings({ section: cakes, isOwn: true })).settings.gitDelivery?.deliveryTarget).toBe("commit-only");
    expect(await settings.updateProjectSettings({ section: cakes, reset: true })).toMatchObject({ isOwn: true, changes: {} });
  });

  it("keep a change that was meant for what holds there from reaching every project", async () => {
    const { settings } = hub();
    expect(await settings.updateSettingsShownIn(cakes, { buildFixAttempts: 4 })).toMatchObject({ buildFixAttempts: 4 });
    await settings.updateProjectSettings({ section: cakes, isOwn: true });
    expect(await settings.updateSettingsShownIn(cakes, { buildFixAttempts: 5 })).toBeNull();
    const switching = settings.updateProjectSettings({ section: tents, isOwn: true });
    expect(await settings.updateSettingsShownIn(tents, { buildFixAttempts: 5 })).toBeNull();
    await switching;
    expect((await settings.getSettings(wholeProject())).buildFixAttempts).toBe(4);
  });

  it("do not take retired keys, and one unreadable value costs only itself", async () => {
    const { settings, kv } = hub();
    await expect(settings.updateProjectSettings({ section: cakes, changes: { nightlyDistillerEnabled: false } as never })).rejects.toThrow();
    await settings.updateProjectSettings({ section: cakes, isOwn: true });
    const [key] = [...kv.keys()];
    kv.set(key!, { isOwn: true, changes: { buildFixAttempts: "many", docsLanguage: "ru", fromTomorrow: 1 }, carefulPaths: ["src/pay", 7, ""] });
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
      expect(said(service, "P", "host", "/copies/tree")).toEqual(["ru", false]);
      expect(said(service, "P", null, "/work/cakes")).toEqual(["ru", false]);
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
    const made = { isOwn: true, changes: { coderFixAttempts: 1, gitDelivery: { deliveryTarget: "push-branch" } } };
    const read = { isOwn: true, changes: { reviewFixAttempts: 1, gitDelivery: { deliveryTarget: "push-branch" } } };

    it("hold in every section of that project until one gets its own, and nothing of them is lost by that", async () => {
      const { settings, kv } = hub({ [OLD]: made });
      for (const place of [cakes, tents, wholeProject()]) {
        expect(await settings.getProjectSettings(place)).toEqual({ ...read, carefulPaths: [], isOfWholeProject: true });
        expect(await settings.getSettings(place)).toMatchObject({ reviewFixAttempts: 1, gitDelivery: { deliveryTarget: "push-branch" } });
      }
      const changed = await settings.updateProjectSettings({ section: cakes, changes: { gitDelivery: { baseBranch: "develop" } } });
      expect(changed).toMatchObject({
        isOwn: true,
        isOfWholeProject: false,
        section: cakes,
        changes: { reviewFixAttempts: 1, gitDelivery: { deliveryTarget: "push-branch", baseBranch: "develop" } },
      });
      expect(await settings.getProjectSettings(tents)).toEqual({ ...read, carefulPaths: [], isOfWholeProject: true });
      expect(kv.get(OLD)).toEqual(made);
    });

    it("do not come back after a section has given them up", async () => {
      const { settings } = hub({ [OLD]: made });
      await settings.updateProjectSettings({ section: cakes, reset: true });
      expect(await settings.getProjectSettings(cakes)).toEqual({ isOwn: true, changes: {}, carefulPaths: [], isOfWholeProject: false });
      await settings.updateProjectSettings({ section: tents, isOwn: false });
      expect((await settings.getSettings(tents)).gitDelivery.deliveryTarget).toBe("open-pr");
    });
  });
});

describe("which folder is the section", () => {
  it.each([
    ["/work/cakes/", "/work/cakes"],
    ["C:\\Work\\Cakes\\", "c:/work/cakes"],
    ["c:/work/cakes", "c:/work/cakes"],
    ["/Work/Cakes", "/Work/Cakes"],
    ["\\\\Server\\Share\\Cakes", "//server/share/cakes"],
    ["/work\\cakes", "/work\\cakes"],
    ["/work/cakes ", "/work/cakes "],
    ["/work/ cakes", "/work/ cakes"],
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
    const plugin = wholePlugin({
      main: { projectId: "P", folder: main },
      tree: { projectId: "P", folder: tree },
      other: { projectId: "P", folder: other },
    });
    cleanups.push(plugin.close);
    const look = (threadId: string) => plugin.rpc<ProjectSettingsOutput>("projectSettingsGet", { projectId: "P", threadId });

    const { section } = await look("tree");
    expect(section).toEqual({ projectId: "P", hostId: "host", folder: main, top: null });
    await plugin.rpc("projectSettingsUpdate", { section, isOwn: true, changes: { buildFixAttempts: 4 } });
    expect(await look("main")).toMatchObject({ isOwn: true, isOfWholeProject: false, settings: { buildFixAttempts: 4 } });
    expect(await look("other")).toMatchObject({ isOwn: false, settings: { buildFixAttempts: 2 }, section: { folder: other } });

    plugin.state.isAway = true;
    await expect(look("tree")).rejects.toThrow();
  });

  it("a chat talks in the language of its section when configured", async () => {
    const [main, copies, other] = [temp(), temp(), temp()];
    copyReady(main, repositoryWith, { "a.txt": "one\n" });
    git(main, "worktree", "add", "-q", join(copies, "tree"));
    symlinkSync(main, join(copies, "link"), "junction");
    const chat = (folder: string) => ({ projectId: "P", folder });
    const plugin = wholePlugin({ main: chat(main), tree: chat(join(copies, "tree")), link: chat(join(copies, "link")), other: chat(other) });
    cleanups.push(plugin.close);

    const { section } = await plugin.rpc<ProjectSettingsOutput>("projectSettingsGet", { projectId: "P", threadId: "main" });
    await plugin.rpc("projectSettingsUpdate", { section, isOwn: true, changes: { chatLanguage: "en" } });
    expect(await plugin.instructionsOf("main")).toContain("in plain English");
    expect(await plugin.instructionsOf("other")).not.toContain("in plain English");
    expect(await plugin.instructionsOf("main", "laptop")).not.toContain("in plain English");
  });

  it("a project without a folder can be read and not changed", async () => {
    const plugin = wholePlugin();
    cleanups.push(plugin.close);
    expect(await plugin.rpc("projectSettingsGet", { projectId: "P" })).toMatchObject({ isOwn: false, section: null });
    await expect(plugin.rpc("projectSettingsUpdate", { section: null, isOwn: true })).rejects.toThrow();
  });

  it("a v2 run follows the section of the folder it was started in, from its models to its delivery", async () => {
    const asked = { settings: [] as SectionOrProject[], copy: [] as SectionOrProject[] };
    const cakes = sectionFrom("proj", "host", { folder: "/work/cakes", top: "/work" });
    const env = driverWithAgents({
      sections: { findSection: async () => cakes },
      settings: {
        getSettings: async (section) => {
          asked.settings.push(section);
          return DEFAULT_ORCHESTRATOR_SETTINGS;
        },
      },
      workspace: {
        prepare: async ({ section, sourcePath }) => {
          asked.copy.push(section);
          return {
            kind: "ready",
            own: { environmentId: "env", workspacePath: "/runs/one", hostId: "host" },
            runWorkspace: { mode: "own", sourcePath } as never,
          };
        },
        restoreReviewedFiles: async () => ({ files: [], savedAs: null }),
        release: async () => ({ released: true, reason: null }),
        releaseFinished: async () => ({ scanned: 0, cleaned: 0, keptActive: 0, cleanedEnvironmentIds: [], errors: [] }),
      },
    });
    cleanups.push(env.close);
    expect(await env.start({ workspaceRoot: "/copies/tree" })).toMatchObject({ ok: true });
    expect(env.run()).toMatchObject({ workspaceRoot: "/runs/one", sectionFolder: "/work/cakes" });
    for (const places of Object.values(asked)) {
      expect(places.length).toBeGreaterThan(0);
      for (const place of places) expect(place).toMatchObject({ projectId: "proj", hostId: "host", folder: "/work/cakes" });
    }
  });

  it("does not start while the machine cannot say whose settings hold", async () => {
    const prepare = vi.fn();
    const env = driverWithAgents({
      sections: { findSection: () => Promise.reject(new Error("host is offline")) },
      workspace: {
        prepare,
        restoreReviewedFiles: async () => ({ files: [], savedAs: null }),
        release: async () => ({ released: true, reason: null }),
        releaseFinished: async () => ({ scanned: 0, cleaned: 0, keptActive: 0, cleanedEnvironmentIds: [], errors: [] }),
      },
    });
    cleanups.push(env.close);
    const answer = await env.start();
    expect(answer).toMatchObject({ ok: false, reasonCode: "machine_unavailable", run: null });
    expect(answer.message).toContain("/work/project did not answer: host is offline. Nothing was started");
    expect(prepare).not.toHaveBeenCalled();
  });
});
