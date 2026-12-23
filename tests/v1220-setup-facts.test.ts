import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { readinessOf } from "@/src/modules/execution-pool";
import { inspectProjectChecksOnHost } from "@/src/modules/execution-pool/server/host";
import { createPmRoomService, createPmRpcHandlers, DEFAULT_ORCHESTRATOR_SETTINGS, type PmHostCaller } from "@/src/modules/pm-room/server";
import { inspectRepoGroundingOnHost } from "@/src/modules/pm-room/server/host";
import { gitIn } from "./support/delivery-run";
import { repositoryWith } from "./support/projects";
import { copyReady } from "./support/ready-copy";
import { cardInMemory } from "./support/project-card";

let folder: string;
let root: string;
beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "go-")));
  root = join(folder, "shop");
  mkdirSync(root);
  copyReady(root, repositoryWith, { "index.html": "<p>Shop</p>\n", "site/index.html": "<p>Site</p>\n" });
});
afterEach(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }));

function setUp() {
  const kept = new Map<string, unknown>();
  const events: unknown[] = [];
  const bridge = {
    kvGet: async (key: string) => kept.get(key), kvSet: async (key: string, value: unknown) => { kept.set(key, value); },
    publishRealtime: (_channel: string, event: unknown) => { events.push(event); }, onPublished: () => undefined,
  } as unknown as CoreBridgeService;
  const service = createPmRoomService({ projectCardService: cardInMemory(),
    pmSqliteRepo: {} as never, codeIntelRepo: {} as never, memoryHubService: {} as never, coreBridgeService: bridge,
    settingsService: { getSettings: async () => DEFAULT_ORCHESTRATOR_SETTINGS, getCommonSettings: async () => DEFAULT_ORCHESTRATOR_SETTINGS, getProjectSettings: async () => ({ isOwn: false, changes: {}, carefulPaths: [] }) } as never,
    callHost: { inspectRepoGrounding: inspectRepoGroundingOnHost } as unknown as PmHostCaller,
    checkArchitecture: () => Promise.reject(new Error("nobody asked")), inspectCarefulPaths: () => Promise.reject(new Error("nobody asked")),
    readReadiness: async ({ workspaceRoot }) => readinessOf(await inspectProjectChecksOnHost({ workspacePath: workspaceRoot })),
  });
  const read = (at = root): Promise<PmGetProjectPassportOutput> => service.getProjectPassport({ projectId: "P", workspaceRoot: at, hostId: "h" });
  const put = (step: string, isAside: boolean, kind = "owner", at = root) => createPmRpcHandlers({ pmRoomService: service, settingsService: {} as never, modelChoiceService: {} as never, coreBridgeService: bridge })
    .pmPutSetupStepAside({ projectId: "P", workspaceRoot: at, hostId: "h", step, isAside } as never, { experimental_vkCaller: { kind } } as never);
  return { read, put, events, kept };
}

describe("what the passport sees of the setup", () => {
  it("the map for agents counts in the folder and above it, up to the top of the repository", async () => {
    const { read } = setUp();
    // Beside the project lies the text of somebody else.
    writeFileSync(join(folder, "AGENTS.md"), "# Other\n");
    expect((await read()).hasAgentsFile).toBe(false);
    writeFileSync(join(root, "AGENTS.md"), "# Shop\n");
    expect([(await read()).hasAgentsFile, (await read(join(root, "site"))).hasAgentsFile]).toEqual([true, true]);
    const plain = join(folder, "plain");
    mkdirSync(plain);
    expect((await read(plain)).hasAgentsFile).toBe(false);
  });

  it("the main branch is on a server once git has sent it there; another branch is not enough", async () => {
    const { read } = setUp();
    const git = gitIn(root);
    const isOnServer = async () => (await read()).readiness!.isMainBranchOnServer;
    mkdirSync(join(folder, "origin"));
    gitIn(join(folder, "origin"))("init", "-q", "--bare");
    git("remote", "add", "origin", join(folder, "origin"));
    git("push", "-q", "origin", "HEAD:refs/heads/topic");
    expect(await isOnServer()).toBe(false);
    // Git answers a question about "main" with everything below that name as well.
    git("push", "-q", "origin", "HEAD:refs/heads/main/topic");
    expect(await isOnServer()).toBe(false);
    git("push", "-q", "origin", ":refs/heads/main/topic");
    git("push", "-q", "origin", "HEAD:refs/heads/main");
    expect(await isOnServer()).toBe(true);
  });

  it("the program holds the layout only by rules it can read", async () => {
    const { read } = setUp();
    expect((await read()).hasLayoutRules).toBe(false);
    mkdirSync(join(root, ".orchestrator"));
    const file = join(root, ".orchestrator", "architecture.json");
    writeFileSync(file, "{ broken");
    expect((await read()).hasLayoutRules).toBe(false);
    writeFileSync(file, JSON.stringify({ areas: [{ name: "all", files: ["src/**"], mayImport: [] }] }));
    expect((await read()).hasLayoutRules).toBe(true);
  });
});

describe("a step nobody needs", () => {
  it("is put aside for this folder by the owner, and can be taken back", async () => {
    const { read, put, events } = setUp();
    await put("server", true);
    await put("map", true);
    await put("map", true);
    expect((await read()).setupAside).toEqual(["server", "map"]);
    // Another folder of the same project has a setup of its own.
    expect((await read(join(root, "site"))).setupAside).toEqual([]);
    expect(await put("server", false)).toEqual({ setupAside: ["map"] });
    expect(events).toContainEqual({ kind: "setup-step-changed", projectId: "P" });
  });

  it("is no decision of an agent, and an unknown one costs nothing", async () => {
    const { read, put, kept } = setUp();
    await expect(put("map", true, "agent")).rejects.toThrow("operator_caller_forbidden");
    expect(kept.size).toBe(0);
    await put("map", true);
    for (const key of kept.keys()) kept.set(key, ["map", "a step of a later version"]);
    expect((await read()).setupAside).toEqual(["map"]);
  });
});
