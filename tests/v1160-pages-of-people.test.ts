import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inspectRepoGroundingHostOutputSchema, PAGES_CHANGED } from "@/src/contracts/pm-schemas";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import { createMemoryHubService, createMemorySqliteRepo } from "@/src/modules/memory-hub/server";
import {
  createCodeIntelRepo,
  createPmRoomService,
  createPmSqliteRepo,
  createSettingsKvRepo,
  createSettingsService,
} from "@/src/modules/pm-room/server";
import {
  inspectProjectRulesOnHost,
  inspectRepoGroundingOnHost,
  writePmPlanningArtifactsOnHost,
} from "@/src/modules/pm-room/server/host";
import { cardInMemory } from "./support/project-card";

const ROADMAP = ".orchestrator/wiki/ROADMAP.md";
const IDEAS = ".orchestrator/wiki/IDEAS.md";
const AI_FACTORY = "# Roadmap\n\n## Milestones\n\n- [x] **M1: Shell**\n";

let root: string;
let dataDir: string;
let host: ReturnType<typeof createFakePluginHost>;
/** Runs once, after the pages were read and before they are written. */
let meanwhile: (() => void) | null;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "go-pages-"));
  dataDir = mkdtempSync(join(tmpdir(), "go-pages-data-"));
  meanwhile = null;
});

afterEach(async () => {
  await host?.harness.lifecycle.dispose();
  rmSync(root, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

const at = (relPath: string) => join(root, ...relPath.split("/"));
const read = (relPath: string) => readFileSync(at(relPath), "utf8");

function write(relPath: string, content: string): void {
  mkdirSync(dirname(at(relPath)), { recursive: true });
  writeFileSync(at(relPath), content, "utf8");
}

function pmRoom() {
  host = createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" });
  host.harness.sdk.stub("threads.get", async () => ({ projectId: "proj-pages", environmentId: "env_pages" }));
  host.harness.sdk.stub("environments.get", async () => ({
    path: root, hostId: "host_pages", isGitRepo: false, branchName: null,
  }));
  const coreBridgeService = createCoreBridgeService(host.bb);
  const pmSqliteRepo = createPmSqliteRepo(host.bb);
  pmSqliteRepo.migrate();
  const service = createPmRoomService({ projectCardService: cardInMemory(),
    checkArchitecture: () => Promise.reject(new Error("nobody asked for the architecture")),
    inspectCarefulPaths: () => Promise.reject(new Error("nobody named a careful path")),
    pmSqliteRepo,
    settingsService: createSettingsService({ settingsKvRepo: createSettingsKvRepo({ coreBridgeService }), coreBridgeService }),
    codeIntelRepo: createCodeIntelRepo({ timeoutMs: 100 }),
    memoryHubService: createMemoryHubService({
      memorySqliteRepo: createMemorySqliteRepo(host.bb), coreBridgeService, callHost: {} as never, nowFn: () => 1,
    }),
    coreBridgeService,
    callHost: {
      inspectRepoGrounding: async (input: Parameters<typeof inspectRepoGroundingOnHost>[0]) => {
        const output = await inspectRepoGroundingOnHost(input);
        return inspectRepoGroundingHostOutputSchema.parse(JSON.parse(JSON.stringify(output)));
      },
      inspectProjectRules: inspectProjectRulesOnHost,
      writePmPlanningArtifacts: async (input: Parameters<typeof writePmPlanningArtifactsOnHost>[0]) => {
        const change = meanwhile;
        meanwhile = null;
        change?.();
        return writePmPlanningArtifactsOnHost(input);
      },
    } as never,
    nowFn: () => 1,
  });
  const ids = { projectId: "proj-pages", threadId: "thr_pages" };
  return {
    setUp: (initialMilestones: string[]) =>
      service.onboardProject({ ...ids, primaryGoal: "Keep what people wrote.", initialMilestones }),
    saveMilestone: (title: string) => service.saveIdeaOrMilestone({ ...ids, kind: "milestone", title }),
    passport: async () => (await service.getProjectPassport(ids)).roadmapMilestones
      .map((milestone) => milestone.id + " " + milestone.title + " " + milestone.status),
  };
}

describe("a page that somebody changes while it is being made", () => {
  it("is kept by a setup that had seen no roadmap", async () => {
    const pilot = "# Roadmap\n\n## Milestones\n\n- [ ] **M1: Pilot**\n\nPilots first, says Ann.\n";
    meanwhile = () => write(ROADMAP, pilot);

    const result = await pmRoom().setUp(["Review"]);

    expect(read(ROADMAP)).toBe(pilot);
    expect(result.keptFiles).toContain(ROADMAP);
    expect(result.notApplied).toEqual(["initialMilestone: Review"]);
  });

  it("keeps both milestones of two chats that save at once", async () => {
    const room = pmRoom();
    await Promise.all([room.saveMilestone("Pilot"), room.saveMilestone("Audit")]);

    expect((await room.passport()).map((row) => row.split(" ")[1]).sort()).toEqual(["Audit", "Pilot"]);
  });

  it("takes a sentence in that a person added just before the save", async () => {
    const room = pmRoom();
    await room.saveMilestone("Pilot");
    meanwhile = () => write(ROADMAP, read(ROADMAP) + "\nPilots first, says Ann.\n");
    await room.saveMilestone("Audit");

    expect(read(ROADMAP)).toContain("Pilots first, says Ann.");
    expect(await room.passport()).toEqual(["M1 Pilot pending", "M2 Audit pending"]);
  });

  it("gives up with a clear message when the page never rests", async () => {
    const room = pmRoom();
    await room.saveMilestone("Pilot");
    let edits = 0;
    const edit = () => {
      edits += 1;
      write(ROADMAP, read(ROADMAP) + "edit " + String(edits) + "\n");
      meanwhile = edit;
    };
    meanwhile = edit;

    await expect(room.saveMilestone("Audit")).rejects.toThrow("Nothing was replaced; try again.");
    expect(edits).toBe(3);
    expect(read(ROADMAP)).toContain("edit 3");
  });

  it("leaves every page alone when one of them changed", () => {
    write(ROADMAP, "mine\n");
    const result = writePmPlanningArtifactsOnHost({
      workspaceRoot: root,
      files: [{ relPath: IDEAS, content: "new\n", basedOn: null }, { relPath: ROADMAP, content: "new\n", basedOn: "older\n" }],
    });

    expect(result).toMatchObject({ ok: false, reasonCode: PAGES_CHANGED, writtenFiles: [] });
    expect(existsSync(at(IDEAS))).toBe(false);
    expect(read(ROADMAP)).toBe("mine\n");
  });

  it("is replaced when only its line ends differ, and always when the caller names no text", () => {
    const save = (basedOn?: string) => writePmPlanningArtifactsOnHost({
      workspaceRoot: root, files: [{ relPath: ROADMAP, content: "new\n", ...(basedOn === undefined ? {} : { basedOn }) }],
    }).ok;
    write(ROADMAP, "one\r\ntwo\r\n");
    expect(save("one\ntwo\n")).toBe(true);
    expect(save()).toBe(true);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("is not replaced when it cannot be read", async () => {
    write(ROADMAP, "a reminder\n");
    chmodSync(at(ROADMAP), 0o000);
    await expect(pmRoom().setUp(["Review"])).rejects.toThrow("cannot be read");
    chmodSync(at(ROADMAP), 0o600);
    expect(read(ROADMAP)).toBe("a reminder\n");
  });
});

describe("a second setup", () => {
  it("leaves the ideas page as people wrote it", async () => {
    const room = pmRoom();
    await room.setUp(["Review"]);
    const own = "# Ideas\n\nAsk Ann before any of these.\n\n## Ideas\n\n- [backlog] **IDEA-0001:** Dark mode — only the reader\n";
    write(IDEAS, own);

    const result = await room.setUp(["Review"]);

    expect(read(IDEAS)).toBe(own);
    expect(result.keptFiles).toContain(IDEAS);
    expect(result.passport.ideasCount).toBe(1);
  });
});

describe("a roadmap that starts with a milestone from chat", () => {
  it("links to the one of AI Factory and numbers after it", async () => {
    write(".ai-factory/ROADMAP.md", AI_FACTORY);
    const room = pmRoom();
    await room.saveMilestone("Pilot");

    expect(await room.passport()).toEqual(["M1 Shell done", "M2 Pilot pending"]);
    const result = await room.setUp(["Shell", "Pilot"]);
    expect(result.notApplied).toEqual([]);
    expect(await room.passport()).toEqual(["M1 Shell done", "M2 Pilot pending"]);
    expect(read(".ai-factory/ROADMAP.md")).toBe(AI_FACTORY);
  });
});
