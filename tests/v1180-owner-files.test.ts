import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import { addInFlightEntry, parseInFlightMarkdown, renderInFlightMarkdown, type InFlightWorkEntry } from "@/src/modules/pm-room";
import {
  createCodeIntelRepo,
  createPmHostClientRepo,
  createPmRoomService,
  createPmSqliteRepo,
  createSettingsKvRepo,
  createSettingsService,
} from "@/src/modules/pm-room/server";
import { writePmPlanningArtifactsOnHost } from "@/src/modules/pm-room/server/host";
import { cardInMemory } from "./support/project-card";

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return { ...real, renameSync: vi.fn(real.renameSync) };
});

const IDEAS = ".orchestrator/wiki/IDEAS.md";
const IN_FLIGHT = ".orchestrator/wiki/IN-FLIGHT.md";

let root: string;
let dataDir: string;
let host: ReturnType<typeof createFakePluginHost> | null = null;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "go-own-"));
  dataDir = mkdtempSync(join(tmpdir(), "go-own-data-"));
});

afterEach(async () => {
  vi.mocked(fs.renameSync).mockReset();
  const real = await vi.importActual<typeof import("node:fs")>("node:fs");
  vi.mocked(fs.renameSync).mockImplementation(real.renameSync);
  await host?.harness.lifecycle.dispose();
  host = null;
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
  const coreBridgeService = createCoreBridgeService(host.bb);
  const pmSqliteRepo = createPmSqliteRepo(host.bb);
  pmSqliteRepo.migrate();
  return createPmRoomService({ projectCardService: cardInMemory(),
    checkArchitecture: () => Promise.reject(new Error("nobody asked for the architecture")),
    inspectCarefulPaths: () => Promise.reject(new Error("nobody named a careful path")),
    pmSqliteRepo,
    settingsService: createSettingsService({ settingsKvRepo: createSettingsKvRepo({ coreBridgeService }), coreBridgeService }),
    codeIntelRepo: createCodeIntelRepo({ timeoutMs: 100 }),
    memoryHubService: { syncProjectWiki: async () => undefined } as never,
    coreBridgeService,
    callHost: createPmHostClientRepo(host.bb, { allowLocalHostFallback: true }),
    nowFn: () => 1,
  });
}

const draft = (more: Record<string, unknown> = {}) => ({
  projectId: "proj-own", workspaceRoot: root, hostId: "local", title: "Pilot", problemStatement: "p", mode: "brownfield", routeKind: "feature",
  appetite: { preset: "small", maxMinutes: 60, maxWaves: 1, tokenBudget: 1000 }, noGos: ["No payments"], selectedOptionId: "A",
  options: (["A", "B", "C"] as const).map((id) => ({
    id, title: "Way " + id, summary: "s", recommended: id === "A", estimatedMinutes: 30, estimatedWaves: 1, riskTier: "low",
    touchedPaths: ["src/a.ts"], tradeOffs: ["t"],
  })),
  rollbackStrategy: "r", touchesUi: true, walkingSkeletonRequired: false, targetPaths: ["src/a.ts"],
  screens: [{ id: "s", heading: "Start", purpose: "p", components: ["Button"], states: ["ready"] }],
  ...more,
});

describe("the sketch of a brief", () => {
  it.each([IDEAS, ".agents/skills/mine/SKILL.md", ".orchestrator/discovery/other/sketch.html"])(
    "is never written over %s, whatever path the draft names", async (relPath) => {
      write(relPath, "mine\n");
      const saved = await pmRoom().saveDiscoveryDraft(draft({ briefId: "b1", sketchRelPath: relPath }));
      expect(read(relPath)).toBe("mine\n");
      expect(saved.sketchRelPath).toBe(".orchestrator/discovery/b1/sketch.html");
      expect(existsSync(at(saved.sketchRelPath!))).toBe(true);
    });

  it("has no brief whose name leads out of its own folder", async () => {
    for (const briefId of ["../wiki", "b1/sketch.html", "a\\b", ".."]) {
      await expect(pmRoom().saveDiscoveryDraft(draft({ briefId }))).rejects.toThrow("briefId");
    }
  });
});

describe("the setup", () => {
  it("writes no skill: general sentences are no knowledge of this project", async () => {
    write("package.json", JSON.stringify({ devDependencies: { typescript: "5", vitest: "4" } }));
    const { writtenFiles } = await pmRoom().onboardProject({ projectId: "proj-own", workspaceRoot: root, hostId: "local", primaryGoal: "g" });
    expect(writtenFiles.length).toBeGreaterThan(0);
    expect(existsSync(at(".agents"))).toBe(false);
  });
});

describe("the page of runs at work", () => {
  const entry: InFlightWorkEntry = {
    runId: "run-2", briefId: "b2", title: "Pilot", routeKind: "feature", claimedPaths: ["src/a.ts"], updatedAt: 2,
  };
  const meta = { projectId: "proj-own", nowMs: 2 };

  it("keeps every line that people wrote when a brief is approved", async () => {
    const mine = "# In flight\n\n## Do not release\n\nAnn is on holiday until Monday.\n\n## Active Runs\n\n- Ben: tax report, by hand\n\n## Later\n\n| a | b |\n";
    write(IN_FLIGHT, mine);
    const room = pmRoom();
    const saved = await room.saveDiscoveryDraft(draft());
    const approval = await room.approveDiscoveryBrief({ briefId: saved.briefId, approvedBriefSha: saved.briefSha });
    expect(approval.ok).toBe(true);
    const after = read(IN_FLIGHT);
    expect(mine.split("\n").filter((line) => !after.split("\n").includes(line))).toEqual([]);
    expect(parseInFlightMarkdown(after).map((run) => run.runId)).toEqual([approval.brief?.handoffRunId]);
  });

  it("adds a run beside the ones that are there, once, and changes nothing else", () => {
    const page = renderInFlightMarkdown([{ ...entry, runId: "run-1" }], meta);
    const added = addInFlightEntry(page, entry, meta);
    expect(parseInFlightMarkdown(added).map((run) => run.runId)).toEqual(["run-1", "run-2"]);
    expect(added.startsWith(page.trimEnd())).toBe(true);
    expect(addInFlightEntry(added, entry, meta)).toBe(added);
  });

  it("takes the place of the line that says nothing is running, and starts a page or a section that is missing", () => {
    expect(addInFlightEntry(renderInFlightMarkdown([], meta), entry, meta)).not.toContain("_No active runs._");
    expect(parseInFlightMarkdown(addInFlightEntry(null, entry, meta))).toEqual([entry]);
    const handwritten = addInFlightEntry("Ann: nothing before Monday.\n", entry, meta);
    expect(handwritten.startsWith("Ann: nothing before Monday.\n")).toBe(true);
    expect(parseInFlightMarkdown(handwritten)).toEqual([entry]);
  });
});

describe("replacing a page", () => {
  const save = () => writePmPlanningArtifactsOnHost({ workspaceRoot: root, files: [{ relPath: IDEAS, content: "new\n" }] });
  const refuse = (code: string) => () => { throw Object.assign(new Error(code), { code }); };

  it.each(["EPERM", "EEXIST"])("leaves the old one when the system refuses with %s", (code) => {
    write(IDEAS, "mine\n");
    vi.mocked(fs.renameSync).mockImplementation(refuse(code));
    expect(save()).toMatchObject({ ok: false, reasonCode: "io_error" });
    expect(read(IDEAS)).toBe("mine\n");
    expect(readdirSync(dirname(at(IDEAS)))).toEqual(["IDEAS.md"]);
  });

  it("works when another program let go of the page a moment later", () => {
    write(IDEAS, "mine\n");
    vi.mocked(fs.renameSync).mockImplementationOnce(refuse("EPERM"));
    expect(save().ok).toBe(true);
    expect(read(IDEAS)).toBe("new\n");
  });
});
