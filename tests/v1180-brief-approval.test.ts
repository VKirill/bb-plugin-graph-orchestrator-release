import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import { shaOfContent } from "@/src/shared/content-sha";
import { createHandoffDriverService } from "@/src/modules/execution-pool/server";
import {
  createCodeIntelRepo,
  createPmHostClientRepo,
  createPmRoomService,
  createPmSqliteRepo,
  createSettingsKvRepo,
  createSettingsService,
} from "@/src/modules/pm-room/server";
import { cardInMemory } from "./support/project-card";

const IN_FLIGHT = ".orchestrator/wiki/IN-FLIGHT.md";
let root: string;
let dataDir: string;
let host: ReturnType<typeof createFakePluginHost>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "go-g1-"));
  dataDir = mkdtempSync(join(tmpdir(), "go-g1-data-"));
});

afterEach(async () => {
  await host.harness.lifecycle.dispose();
  rmSync(root, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

function pmRoom(more: { places?: Record<string, unknown>; started?: ReadonlySet<string>; starting?: ReadonlySet<string> } = {}) {
  host = createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" });
  const coreBridgeService = { ...createCoreBridgeService(host.bb), ...more.places } as ReturnType<typeof createCoreBridgeService>;
  const repo = createPmSqliteRepo(host.bb);
  repo.migrate();
  const client = createPmHostClientRepo(host.bb, { allowLocalHostFallback: true });
  const machine = { down: false };
  const service = createPmRoomService({ projectCardService: cardInMemory(),
    checkArchitecture: () => Promise.reject(new Error("nobody asked for the architecture")),
    inspectCarefulPaths: () => Promise.reject(new Error("nobody named a careful path")),
    pmSqliteRepo: repo,
    settingsService: createSettingsService({ settingsKvRepo: createSettingsKvRepo({ coreBridgeService }), coreBridgeService }),
    codeIntelRepo: createCodeIntelRepo({ timeoutMs: 100 }),
    memoryHubService: { syncProjectWiki: async () => undefined } as never,
    coreBridgeService,
    callHost: {
      ...client,
      writePmPlanningArtifacts: async (...args: Parameters<typeof client.writePmPlanningArtifacts>) => {
        if (machine.down) throw new Error("machine asleep");
        return client.writePmPlanningArtifacts(...args);
      },
    },
    nowFn: () => 1,
    isAutonomousRun: (runId) => more.started?.has(runId) === true,
    isRunStarting: (runId) => more.starting?.has(runId) === true,
  });
  const approvedEvents = () => host.harness.inspection.realtimeSignals
    .filter((signal) => (signal.payload as { kind?: string }).kind === "g1-approved").length;
  return { service, repo, machine, approvedEvents, runs: () => repo.listBriefs({ projectId: "proj-g1" }).flatMap(({ handoffRunId }) => handoffRunId ?? []) };
}

const screens = (heading: string) => [{ id: "s", heading, purpose: "p", components: ["Button"], states: ["ready"] }];
const draft = (more: Record<string, unknown> = {}) => ({
  briefId: "b1", projectId: "proj-g1", threadId: "thr-1", workspaceRoot: root, hostId: "local", title: "Pilot", problemStatement: "p",
  mode: "brownfield", routeKind: "feature", appetite: { preset: "small", maxMinutes: 60, maxWaves: 1, tokenBudget: 1000 },
  noGos: ["No payments"], selectedOptionId: "A",
  options: (["A", "B", "C"] as const).map((id) => ({
    id, title: "Way " + id, summary: "s", recommended: id === "A", estimatedMinutes: 30, estimatedWaves: 1, riskTier: "low",
    touchedPaths: ["src/a.ts"], tradeOffs: ["t"],
  })),
  rollbackStrategy: "r", touchesUi: true, walkingSkeletonRequired: false, targetPaths: ["src/a.ts"], screens: screens("Start"),
  ...more,
});

describe("a brief that is approved", () => {
  it("cannot be opened again by saving a draft under its ID, and its files stay", async () => {
    const { service, repo } = pmRoom();
    const saved = await service.saveDiscoveryDraft(draft());
    await service.approveDiscoveryBrief({ briefId: "b1", approvedBriefSha: saved.briefSha });
    const approved = repo.getBrief("b1");
    const page = readFileSync(join(root, saved.briefRelPath!), "utf8");

    await expect(service.saveDiscoveryDraft(draft({ title: "Other" }))).rejects.toThrow("approved");

    expect(repo.getBrief("b1")).toEqual(approved);
    expect(readFileSync(join(root, saved.briefRelPath!), "utf8")).toBe(page);
  });

  it("is not opened again by a choice card that was answered after the approval", async () => {
    const { service, repo } = pmRoom();
    const saved = await service.saveDiscoveryDraft(draft());
    const choice = service.requestAbcChoice({ threadId: "thr-1", briefId: "b1" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await service.approveDiscoveryBrief({ briefId: "b1", approvedBriefSha: saved.briefSha });
    host.harness.submitInteraction(host.harness.pendingInteractions[0]!.id, { selectedOptionId: "B" });

    await expect(choice).rejects.toThrow("approved");
    expect(repo.getBrief("b1")).toMatchObject({ status: "approved", selectedOptionId: "A" });
  });
});

describe("a draft", () => {
  it("does not move to another project", async () => {
    const { service, repo } = pmRoom();
    await service.saveDiscoveryDraft(draft());
    await expect(service.saveDiscoveryDraft(draft({ projectId: "proj-other" }))).rejects.toThrow("proj-g1");
    expect(repo.getBrief("b1")?.projectId).toBe("proj-g1");
  });

  it("keeps its chat and its folder when a later save does not name them", async () => {
    const { service } = pmRoom();
    await service.saveDiscoveryDraft(draft());
    const { threadId: _thread, workspaceRoot: _root, hostId: _host, ...rest } = draft({ title: "Better" });
    expect(await service.saveDiscoveryDraft(rest)).toMatchObject({ title: "Better", threadId: "thr-1", workspaceRoot: root, hostId: "local" });
  });

  it("is not changed by a choice made on an older text", async () => {
    const { service, repo } = pmRoom();
    await service.saveDiscoveryDraft(draft());
    const choice = service.requestAbcChoice({ threadId: "thr-1", briefId: "b1" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await service.saveDiscoveryDraft(draft({ title: "Rewritten" }));
    host.harness.submitInteraction(host.harness.pendingInteractions[0]!.id, { selectedOptionId: "B" });

    await expect(choice).rejects.toThrow("changed");
    expect(repo.getBrief("b1")).toMatchObject({ title: "Rewritten", selectedOptionId: "A" });
  });
});

describe("what the owner approves", () => {
  it.each([
    ["the screens", () => ({ screens: screens("Pay now") })],
    ["the folder", () => ({ workspaceRoot: dataDir })],
  ])("is no longer valid when %s changed", async (_what, change) => {
    const { service, runs } = pmRoom();
    const seen = await service.saveDiscoveryDraft(draft());
    expect((await service.saveDiscoveryDraft(draft(change()))).briefSha).not.toBe(seen.briefSha);
    const approval = await service.approveDiscoveryBrief({ briefId: "b1", approvedBriefSha: seen.briefSha });
    expect(approval).toMatchObject({ ok: false, blockingReasons: ["stale_or_mismatched_brief_sha"] });
    expect(runs()).toEqual([]);
  });

  it("can still be approved when it was stored before the version covered the screens", async () => {
    const { service, repo } = pmRoom();
    const saved = await service.saveDiscoveryDraft(draft());
    const { screens: _s, briefId: _b, projectId: _p, threadId: _t, status: _st, briefSha: _sha, approvedBriefSha: _a, handoffRunId: _h,
      workspaceRoot: _w, hostId: _ho, briefRelPath: _br, createdAt: _c, updatedAt: _u, ...core } = saved;
    const oldSha = shaOfContent(core);
    expect(oldSha).not.toBe(saved.briefSha);
    repo.saveBriefDraft({ ...saved, briefSha: oldSha });
    expect((await service.approveDiscoveryBrief({ briefId: "b1", approvedBriefSha: oldSha })).ok).toBe(true);
  });
});

describe("an approval of a screen that is out of date", () => {
  it("is refused when another variant was approved meanwhile, and repeated when it is the same", async () => {
    const { service, runs } = pmRoom();
    const { briefSha } = await service.saveDiscoveryDraft(draft());
    const approve = (selectedOptionId: "A" | "B") => service.approveDiscoveryBrief({ briefId: "b1", approvedBriefSha: briefSha, selectedOptionId });
    expect((await approve("B")).ok).toBe(true);
    expect(await approve("A")).toMatchObject({ ok: false, reasonCode: "stale_or_mismatched_brief_sha" });
    expect(await approve("B")).toMatchObject({ ok: true, brief: { selectedOptionId: "B" } });
    expect(runs()).toHaveLength(1);
  });
});

describe("the folder of a proposal that names none", () => {
  const open = (named: Record<string, unknown> = {}) => draft({ touchesUi: false, workspaceRoot: null, hostId: null, ...named });
  const chatIn = (workspacePath: string) => ({ resolveThreadWorkspace: async () => ({ threadId: "thr-1", projectId: "proj-g1", environmentId: "env", workspacePath, hostId: "local", isGitRepo: true, branchName: null }) });
  /** A chat that was opened through a link. The screens know the folder as the machine calls it. */
  const linked = () => { const link = join(dataDir, "link"); symlinkSync(root, link, "junction"); return link; };

  it.each([["without screens", {}], ["with screens", { touchesUi: true }], ["with its machine only", { hostId: "local" }]])("is the one of its chat, as the machine calls it: %s", async (_name, named) => {
    const { service, repo } = pmRoom({ places: chatIn(linked()) });
    const saved = await service.saveDiscoveryDraft(open(named));
    expect(repo.getBrief("b1")).toMatchObject({ workspaceRoot: realpathSync(root), hostId: "local" });
    const { brief } = await service.approveDiscoveryBrief({ briefId: "b1", approvedBriefSha: saved.briefSha, start: true });
    expect(brief).toMatchObject({ workspaceRoot: realpathSync(root), hostId: "local" });
  });

  it("stays open where nobody can tell it, and the proposal is kept all the same", async () => {
    const isOpen = { workspaceRoot: null, hostId: null };
    expect(await pmRoom({ places: chatIn(root) }).service.saveDiscoveryDraft(open({ threadId: null }))).toMatchObject(isOpen);
    await host.harness.lifecycle.dispose();
    expect(await pmRoom({ places: { resolveThreadWorkspace: async () => { throw new Error("no such chat"); } } }).service.saveDiscoveryDraft(open())).toMatchObject(isOpen);
    await host.harness.lifecycle.dispose();
    expect(await pmRoom({ places: chatIn(join(root, "gone")) }).service.saveDiscoveryDraft(open())).toMatchObject(isOpen);
  });

  it("is not a folder that holds several projects, and nothing is written there", async () => {
    for (const name of ["flowers", "bakery"]) mkdirSync(join(root, name, ".git"), { recursive: true });
    const { service } = pmRoom({ places: chatIn(root) });
    expect(await service.saveDiscoveryDraft(open())).toMatchObject({ workspaceRoot: null, hostId: null });
    expect(readdirSync(root).sort()).toEqual(["bakery", "flowers"]);
  });
});

describe("the place of an approval", () => {
  const half = (named: Record<string, unknown>) => draft({ touchesUi: false, workspaceRoot: null, hostId: null, ...named });
  // The chat of the brief works in this folder on this machine. While the proposal was made nobody could tell.
  let isKnown = false;
  beforeEach(() => { isKnown = false; });
  const places = { resolveThreadWorkspace: async () => {
    if (!isKnown) throw new Error("machine asleep");
    return { threadId: "thr-1", projectId: "proj-g1", environmentId: "env", workspacePath: root, hostId: "local", isGitRepo: true, branchName: null };
  } };

  it("is completed by the chat of the brief, not by half of what the screen shows", async () => {
    const { service } = pmRoom({ places });
    const { briefSha } = await service.saveDiscoveryDraft(half({ hostId: "local" }));
    isKnown = true;
    // Only a folder, and it is one of another machine.
    const { brief } = await service.approveDiscoveryBrief({ briefId: "b1", approvedBriefSha: briefSha, workspaceRoot: dataDir });
    expect(brief).toMatchObject({ workspaceRoot: root, hostId: "local" });
    expect(existsSync(join(root, IN_FLIGHT))).toBe(true);
    expect(existsSync(join(dataDir, IN_FLIGHT))).toBe(false);
  });

  it("is stored whole when the brief named nothing, so every screen starts it there", async () => {
    const { service } = pmRoom({ places });
    const { briefSha } = await service.saveDiscoveryDraft(half({}));
    isKnown = true;
    const { brief } = await service.approveDiscoveryBrief({ briefId: "b1", approvedBriefSha: briefSha, start: true });
    expect(brief).toMatchObject({ workspaceRoot: root, hostId: "local" });
  });

  it("is not another one the second time", async () => {
    const { service } = pmRoom({ places });
    const { briefSha } = await service.saveDiscoveryDraft(half({}));
    isKnown = true;
    const approve = (workspaceRoot?: string) => service.approveDiscoveryBrief({
      briefId: "b1", approvedBriefSha: briefSha, ...(workspaceRoot === undefined ? {} : { workspaceRoot, hostId: "local" }),
    });
    expect((await approve(root)).ok).toBe(true);
    expect(await approve(dataDir)).toMatchObject({ ok: false, reasonCode: "workspace_binding_mismatch" });
    expect((await approve()).ok).toBe(true);
  });

  it("has to be known before a run is to follow", async () => {
    const { service, runs } = pmRoom({ places: { resolveThreadWorkspace: async () => { throw new Error("no such chat"); } } });
    const { briefSha } = await service.saveDiscoveryDraft(half({}));
    const approve = (start: boolean) => service.approveDiscoveryBrief({ briefId: "b1", approvedBriefSha: briefSha, start });
    expect(await approve(true)).toMatchObject({ ok: false, reasonCode: "place_unknown" });
    expect(runs()).toEqual([]);
    expect(await approve(false)).toMatchObject({ ok: true, brief: { workspaceRoot: null, hostId: null } });
  });

  it("is looked up for a proposal with screens, whose sketch has to lie somewhere", async () => {
    isKnown = true;
    const { service } = pmRoom({ places });
    const saved = await service.saveDiscoveryDraft(draft({ workspaceRoot: null, hostId: null }));
    expect(existsSync(join(root, saved.sketchRelPath!))).toBe(true);
    expect((await service.approveDiscoveryBrief({ briefId: "b1", approvedBriefSha: saved.briefSha })).ok).toBe(true);
  });

  it("stops the approval when only the machine is known", async () => {
    isKnown = true;
    const { service, runs } = pmRoom({ places: { ...places, resolveProjectWorkspace: async () => null } });
    const { briefSha } = await service.saveDiscoveryDraft(half({ hostId: "machine-b" }));
    expect(await service.approveDiscoveryBrief({ briefId: "b1", approvedBriefSha: briefSha })).toMatchObject({ ok: false, reasonCode: "place_unknown" });
    expect(runs()).toEqual([]);
  });
});

describe("an approval with a run to follow", () => {
  it("cannot be given up while the machine prepares it, and other screens hear when it is", async () => {
    const starting = new Set<string>();
    const { service } = pmRoom({ starting });
    const { briefSha } = await service.saveDiscoveryDraft(draft());
    const approve = (start: boolean) => service.approveDiscoveryBrief({ briefId: "b1", approvedBriefSha: briefSha, start });
    const { brief } = await approve(true);
    starting.add(brief!.handoffRunId!);
    expect(await approve(false)).toMatchObject({ ok: false, reasonCode: "start_in_progress" });
    expect(service.countPendingDecisions()).toBe(1);
    starting.clear();
    const updates = () => host.harness.inspection.realtimeSignals.filter((signal) => (signal.payload as { kind?: string }).kind === "brief-updated").length;
    const before = updates();
    expect((await approve(false)).ok).toBe(true);
    expect(updates()).toBe(before + 1);
    await approve(false);
    expect(updates()).toBe(before + 1);
  });

  it("is known to be starting for as long as the machine prepares its working copy", async () => {
    let refuse!: () => void;
    const prepared = new Promise<{ kind: "refused"; reasonCode: string; message: string }>((done) => {
      refuse = () => done({ kind: "refused", reasonCode: "machine_unavailable", message: "asleep" });
    });
    const driver = createHandoffDriverService({
      handoffRepo: { getPipelineByRunId: () => null } as never, executionPoolService: {} as never, coreBridgeService: {} as never,
      prepareRunWorkspace: () => prepared,
    });
    const start = driver.startPipeline({ runId: "run-1", projectId: "p", workspaceRoot: "/w", hostId: "h", routeKind: "fix", title: "Fix", goal: "Fix it." });
    expect([driver.isStarting("run-1"), driver.isStarting("run-2")]).toEqual([true, false]);
    refuse();
    expect((await start).ok).toBe(false);
    expect(driver.isStarting("run-1")).toBe(false);
  });

  it("waits for the owner until the run is there or no longer wanted", async () => {
    const started = new Set<string>();
    const { service } = pmRoom({ started });
    const { briefSha } = await service.saveDiscoveryDraft(draft());
    const approve = (start?: boolean) => service.approveDiscoveryBrief({ briefId: "b1", approvedBriefSha: briefSha, ...(start === undefined ? {} : { start }) });
    const waiting = () => [service.listDiscoveryBriefs({ status: "awaiting_approval" }).length, service.countPendingDecisions()];
    await approve();
    expect(waiting()).toEqual([0, 0]);
    const { brief } = await approve(true);
    expect(brief?.startPending).toBe(true);
    expect(waiting()).toEqual([1, 1]);
    await approve(false);
    expect(waiting()).toEqual([0, 0]);
    await approve(true);
    started.add(brief!.handoffRunId!);
    expect(waiting()).toEqual([0, 0]);
    expect(service.listDiscoveryBriefs({ status: "approved" })[0]?.startPending).toBeUndefined();
  });
});

describe("an approval whose files could not be written", () => {
  it("stays with the owner and is finished by approving again, with one run and one message", async () => {
    const { service, machine, approvedEvents, runs } = pmRoom();
    const saved = await service.saveDiscoveryDraft(draft());
    const approve = () => service.approveDiscoveryBrief({ briefId: "b1", approvedBriefSha: saved.briefSha });
    machine.down = true;
    await expect(approve()).rejects.toThrow("Approve it again");
    await expect(approve()).rejects.toThrow("machine asleep");
    expect(approvedEvents()).toBe(0);
    expect(service.countPendingDecisions()).toBe(1);
    expect(service.listDiscoveryBriefs({ projectId: "proj-g1", status: "awaiting_approval" })).toMatchObject([{ briefId: "b1", status: "approved" }]);
    expect(existsSync(join(root, IN_FLIGHT))).toBe(false);

    machine.down = false;
    // The list may have been loaded again meanwhile, so the owner approves the version it shows now.
    const shown = service.listDiscoveryBriefs({ status: "awaiting_approval" })[0]!;
    const approval = await service.approveDiscoveryBrief({ briefId: "b1", approvedBriefSha: shown.briefSha });

    expect(approval).toMatchObject({ ok: true, brief: { handoffRunId: runs()[0] } });
    expect(runs()).toHaveLength(1);
    expect(readFileSync(join(root, IN_FLIGHT), "utf8")).toContain(runs()[0]!);
    expect(readFileSync(join(root, saved.briefRelPath!), "utf8")).toContain("gate_status: approved");
    expect(service.countPendingDecisions()).toBe(0);
    expect((await approve()).ok).toBe(true);
    expect(approvedEvents()).toBe(1);
  });
});
